/**
 * What a callback from the relay does to a session
 * (`packages/core/src/relay.ts`, "The relay's callbacks to the API").
 *
 * A night runs itself from these facts:
 *
 * - `track-started` starts the session if the room has none (the room's name
 *   is the session's id, and the session's time zero is that track's start
 *   on the relay's clock) and publishes the feed;
 * - `track-ended` changes nothing: the log has no event for a feed that
 *   stopped, and the track's file only exists once the room is closed;
 * - `room-emptied` starts the wait after which an abandoned night is ended;
 * - `room-closed` records every track that left a file, ends the session if
 *   nobody had, and assembly follows;
 * - `relay-started` has the API look at every night again (`reconcile.ts`).
 *
 * Each callback is taken as a fact on its own. The relay sends one until it
 * is acknowledged and promises no order, so nothing here relies on another
 * callback having come first: `room-closed` alone can make the whole
 * session, and a `track-started` that arrives after it is too late and
 * changes nothing. Every command carries the fact's id in its idempotency
 * key (`relayIdempotencyKey`), so a callback handled twice repeats the first
 * time's commands and changes nothing.
 *
 * The decision is `commandsForCallback`, a plain function from the callback
 * and the looked-up session to a list of commands, like `commandsFor` for
 * LiveKit's webhooks. `handleRelayCallback` is the thin part around it.
 */
import { NightModule } from "../detection/nightModule.ts";
import {
  RELAY_PROTOCOL_VERSION,
  RelayCallback,
  relayEventIds,
  relayIdempotencyKey,
  relayKeys,
  trackKindOfSource,
  type Cause as EventCause,
  type Id,
  type RelayTrackFacts,
  type TrackKind,
} from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { sessionTitle } from "../livekit/room.ts";
import { NotFound, Rejected, SessionCommands, type CommandContext } from "../services/Commands.ts";
import type { EventStoreError } from "../services/EventStore.ts";
import { ReadModels, type ReadModelError, type SessionDetailRecord } from "../services/ReadModels.ts";
import type { RelayUnavailable } from "../services/Relay.ts";
import { SessionAssembly } from "../services/SessionAssembly.ts";
import { RelayNights } from "../services/RelayNights.ts";

// ---------------------------------------------------------------------------
// Reading a callback's body
// ---------------------------------------------------------------------------

/** The events this API acts on. Any other name is an event from a newer relay: acknowledged and ignored. */
const KNOWN_EVENTS: ReadonlySet<string> = new Set<RelayCallback["event"]>([
  "relay-started",
  "track-started",
  "track-ended",
  "room-emptied",
  "room-closed",
]);

export type ReadCallback =
  | { readonly _tag: "Callback"; readonly callback: RelayCallback }
  /** Well formed, and nothing this API has a use for. Answered 200. */
  | { readonly _tag: "Ignored"; readonly event: string }
  /** Never going to be readable. 400: not JSON, or another protocol version. 422: a known event that does not fit its shape. */
  | { readonly _tag: "Unreadable"; readonly status: 400 | 422; readonly why: string };

/**
 * A callback's body, once its signature has been checked. The contract's
 * rule: a reader ignores events it does not know, refuses a version it does
 * not speak, and says "never send this again" for what it cannot read.
 */
export const readRelayCallback = (body: string): ReadCallback => {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return { _tag: "Unreadable", status: 400, why: "the body is not JSON" };
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    return { _tag: "Unreadable", status: 400, why: "the body is not an object" };
  }
  const { version, event } = json as { readonly version?: unknown; readonly event?: unknown };
  if (version !== RELAY_PROTOCOL_VERSION) {
    return { _tag: "Unreadable", status: 400, why: `relay protocol version ${JSON.stringify(version)}, and this API speaks ${RELAY_PROTOCOL_VERSION}` };
  }
  if (typeof event !== "string") return { _tag: "Unreadable", status: 422, why: "the callback names no event" };
  if (!KNOWN_EVENTS.has(event)) return { _tag: "Ignored", event };
  const decoded = Schema.decodeUnknownOption(RelayCallback)(json);
  return decoded._tag === "Some"
    ? { _tag: "Callback", callback: decoded.value }
    : { _tag: "Unreadable", status: 422, why: `a ${event} callback that does not have the contract's shape` };
};

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

/** A callback is nobody's click: its commands are the system's. */
const SYSTEM: EventCause = { _tag: "System" };

const contextFor = (eventId: string, command: string): CommandContext => ({
  cause: SYSTEM,
  idempotencyKey: relayIdempotencyKey(eventId, command),
});

export type CallbackCommand =
  | {
      readonly _tag: "StartSession";
      readonly sessionId: Id;
      readonly title: string;
      readonly startedAt: Date;
      readonly context: CommandContext;
    }
  | {
      readonly _tag: "PublishFeed";
      readonly sessionId: Id;
      readonly feed: {
        readonly feedId: Id;
        readonly kind: TrackKind;
        readonly ownerUserId: string;
        readonly ownerName: string;
        readonly label: string;
      };
      readonly context: CommandContext;
    }
  | {
      readonly _tag: "RecordTrack";
      readonly sessionId: Id;
      /** Everything is said here, so the record does not depend on the feed having been published. */
      readonly track: {
        readonly trackId: Id;
        readonly kind: TrackKind;
        readonly label: string;
        readonly ownerUserId: string;
        readonly startedAt: Date;
        readonly endedAt: Date;
        readonly file: string;
        readonly mimeType: string;
      };
      readonly context: CommandContext;
    }
  | { readonly _tag: "EndSession"; readonly sessionId: Id; readonly endedAt: Date; readonly context: CommandContext }
  /** Not a command on the log: `SessionAssembly.start`, which is harmless to repeat. */
  | { readonly _tag: "StartAssembly"; readonly sessionId: Id }
  /** Not on the log either: start the wait after which an empty room is closed (`RelayNights.roomEmptied`). */
  | { readonly _tag: "WaitForEmptyRoom"; readonly room: Id; readonly since: string }
  /** Look at every night again: the relay has started and remembers none of them (`RelayNights.reconcile`). */
  | { readonly _tag: "Reconcile" };

/** What the decision needs to know beyond the callback itself. */
export interface CallbackFacts {
  /** The session whose id is the room's name, as the read models have it. Undefined when there is none. */
  readonly session: Pick<SessionDetailRecord, "status" | "startedAt" | "recordedTracks"> | undefined;
}

/**
 * The feed a track is, from the relay's facts alone. The key is the one the
 * track's own `track-started` uses, whichever callback brings the facts, so
 * the same feed told twice (by `track-started` and again by `room-closed`)
 * is one command.
 */
const publish = (sessionId: Id, track: RelayTrackFacts): CallbackCommand => ({
  _tag: "PublishFeed",
  sessionId,
  feed: {
    feedId: track.id,
    kind: trackKindOfSource(track.source),
    ownerUserId: track.ownerUserId,
    ownerName: track.ownerName,
    label: track.label,
  },
  context: contextFor(relayEventIds.trackStarted(track.id), "publish"),
});

/** The commands one callback leads to, in the order to send them. Empty for a fact that changes nothing. */
export const commandsForCallback = (callback: RelayCallback, facts: CallbackFacts): ReadonlyArray<CallbackCommand> => {
  const { session } = facts;
  switch (callback.event) {
    case "relay-started":
      return [{ _tag: "Reconcile" }];

    case "track-started": {
      const track = callback.track;
      // The two must agree; a callback that contradicts itself is not acted on.
      if (track.room !== callback.room) return [];
      const sessionId = callback.room;
      // The night is over; a track published while the room closes belongs to nothing.
      if (session !== undefined && session.status !== "recording") return [];
      if (session !== undefined) return [publish(sessionId, track)];
      // The session starts with the first thing published, at that track's
      // start on the relay's clock: every later time of the night is measured
      // from there, and the API's own clock is not mixed in.
      const startedAt = new Date(track.startedAtMs);
      return [
        { _tag: "StartSession", sessionId, title: sessionTitle(startedAt), startedAt, context: contextFor(callback.id, "start") },
        publish(sessionId, track),
      ];
    }

    case "track-ended":
      return [];

    case "room-emptied":
      return [{ _tag: "WaitForEmptyRoom", room: callback.room, since: callback.id }];

    case "room-closed": {
      const sessionId = callback.room;
      // Already assembled: too late for anything in this report.
      if (session?.status === "ready") return [];
      const tracks = [...callback.recorded.map((recorded) => recorded.track), ...callback.unrecorded.map((unrecorded) => unrecorded.track)]
        .filter((track) => track.room === sessionId)
        .sort((a, b) => a.startedAtMs - b.startedAtMs);
      // A room nobody published in, closed: there never was a night.
      if (session === undefined && tracks.length === 0) return [];
      const commands: Array<CallbackCommand> = [];
      const open = session === undefined || session.status === "recording";
      const startedAtMs = session === undefined ? tracks[0]!.startedAtMs : Date.parse(session.startedAt);
      if (session === undefined) {
        // No `track-started` ever arrived. The report repeats every track's
        // facts, so the night is made from it: it began with its first track.
        const startedAt = new Date(startedAtMs);
        commands.push({
          _tag: "StartSession",
          sessionId,
          title: sessionTitle(startedAt),
          startedAt,
          context: contextFor(callback.id, "start"),
        });
      }
      // Feeds can only be published into a session that has not ended; the
      // recordings below say what they are either way.
      if (open) commands.push(...tracks.map((track) => publish(sessionId, track)));
      const known = new Set<string>((session?.recordedTracks ?? []).map((track) => track.trackId));
      for (const recorded of callback.recorded) {
        const track = recorded.track;
        if (track.room !== sessionId || known.has(track.id)) continue;
        // The only files a session may point at are the relay's own, in its own folder.
        if (!recorded.file.startsWith(relayKeys.filePrefix(sessionId))) continue;
        commands.push({
          _tag: "RecordTrack",
          sessionId,
          track: {
            trackId: track.id,
            kind: trackKindOfSource(track.source),
            label: track.label,
            ownerUserId: track.ownerUserId,
            startedAt: new Date(recorded.firstFrameAtMs),
            // A file of one frame begins and ends at the same moment.
            endedAt: new Date(Math.max(recorded.firstFrameAtMs, recorded.lastFrameAtMs)),
            file: recorded.file,
            mimeType: recorded.mimeType,
          },
          context: contextFor(callback.id, `record:${track.id}`),
        });
      }
      if (open) {
        commands.push({
          _tag: "EndSession",
          sessionId,
          // Never before the session's own start, which the log would refuse.
          endedAt: new Date(Math.max(callback.closedAtMs, startedAtMs)),
          context: contextFor(callback.id, "end"),
        });
      }
      // Assembly deletes a night that recorded nothing, as it does on LiveKit.
      commands.push({ _tag: "StartAssembly", sessionId });
      return commands;
    }
  }
};

// ---------------------------------------------------------------------------
// The thin part
// ---------------------------------------------------------------------------

/**
 * Sends one command. A command the log refuses (`Rejected`, `NotFound`) is
 * logged and passed over: it means the session has moved on (started by
 * another delivery, ended or deleted by an admin), and sending the callback
 * again would be refused again. A failure of the store itself, or of the
 * relay during reconciliation, is passed on, so the callback is answered
 * with an error and the relay sends it again.
 */
const send = (
  command: CallbackCommand,
): Effect.Effect<void, EventStoreError | ReadModelError | RelayUnavailable, SessionCommands | SessionAssembly | RelayNights> =>
  Effect.gen(function* () {
    const sessions = yield* SessionCommands;
    switch (command._tag) {
      case "StartSession": {
        // A deployment that plays one game says which (`NIGHT_MODULE`): its nights are that game's from the start.
        const moduleId = yield* NightModule;
        return yield* sessions.start(
          { sessionId: command.sessionId, title: command.title, startedAt: command.startedAt, ...(moduleId === undefined ? {} : { moduleId }) },
          command.context,
        );
      }
      case "PublishFeed":
        return yield* sessions.publishFeed(command.sessionId, command.feed, command.context);
      case "RecordTrack":
        return yield* sessions.recordTrack(command.sessionId, command.track, command.context);
      case "EndSession":
        return yield* sessions.end(command.sessionId, { endedAt: command.endedAt }, command.context);
      case "StartAssembly":
        return yield* (yield* SessionAssembly).start(command.sessionId);
      case "WaitForEmptyRoom":
        return yield* (yield* RelayNights).roomEmptied(command.room, command.since);
      case "Reconcile":
        return yield* (yield* RelayNights).reconcile;
    }
  }).pipe(
    Effect.catchIf(
      (error): error is NotFound | Rejected => error instanceof NotFound || error instanceof Rejected,
      (error) => Effect.logWarning(`a relay callback's ${command._tag} was refused`, error),
    ),
  );

/** The room a callback is about, when it is about one. */
const roomOf = (callback: RelayCallback): Id | undefined => (callback.event === "relay-started" ? undefined : callback.room);

/**
 * Handles one verified callback: looks up the room's session and sends what
 * `commandsForCallback` decides. Safe to run twice for the same callback.
 */
export const handleRelayCallback = (
  callback: RelayCallback,
): Effect.Effect<
  void,
  EventStoreError | ReadModelError | RelayUnavailable,
  SessionCommands | SessionAssembly | ReadModels | RelayNights
> =>
  Effect.gen(function* () {
    const room = roomOf(callback);
    // `track-ended` needs nothing looked up, and nothing done.
    if (callback.event === "track-ended") return;
    let session: SessionDetailRecord | undefined;
    if (room !== undefined) {
      const readModels = yield* ReadModels;
      // After the projections have caught up with the commands of earlier callbacks.
      yield* readModels.caughtUp;
      session = yield* readModels.getSession(room);
    }
    yield* Effect.forEach(commandsForCallback(callback, { session }), send, { discard: true });
    if (room !== undefined) yield* (yield* ReadModels).caughtUp;
  });
