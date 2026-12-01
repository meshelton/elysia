/**
 * What a LiveKit webhook does to a session.
 *
 * A night runs itself from these events:
 *
 * - the first `track_published` in a room starts the session (the room's
 *   name is the session's id) and every one publishes a feed;
 * - `egress_ended` with a finished file records a track;
 * - `room_finished` ends a session nobody ended by hand, and removes the
 *   room's ingresses so OBS cannot stream into a night that is over;
 * - once the session has ended and nothing in its room is still being
 *   recorded, assembly starts, or the session is deleted if it recorded
 *   nothing at all.
 *
 * The decision is `commandsFor`, a plain function from the event and a few
 * looked-up facts to a list of commands. `handleLiveKitEvent` is the thin
 * part around it: it looks the facts up and sends the commands.
 *
 * LiveKit delivers a webhook more than once. Every command therefore carries
 * the event's id in its idempotency key, so the second delivery repeats the
 * first one's commands and changes nothing.
 */
import { feedOfTrack, ownerOfIdentity, type Cause as EventCause, type Id, type TrackKind } from "@smash-clips/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { NotFound, Rejected, SessionCommands, type CommandContext } from "../services/Commands.ts";
import type { EventStoreError } from "../services/EventStore.ts";
import { LiveKit, type LiveKitEvent } from "../services/LiveKit.ts";
import { ReadModels, type ReadModelError, type SessionDetailRecord } from "../services/ReadModels.ts";
import { SessionAssembly } from "../services/SessionAssembly.ts";
import { feedIdFor, mimeTypeOfFile, sessionIdOfRoom, sessionTitle } from "./room.ts";

/** A webhook is nobody's click: its commands are the system's. */
const SYSTEM: EventCause = { _tag: "System" };

/** One key per command per event, so two commands from one event never share a key. */
const contextFor = (eventId: string, command: string): CommandContext => ({
  cause: SYSTEM,
  idempotencyKey: `livekit:${eventId}:${command}`,
});

export type WebhookCommand =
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
      /** No kind or label: they come from the feed published with the same id. */
      readonly track: {
        readonly trackId: Id;
        readonly startedAt: Date;
        readonly endedAt: Date;
        readonly file: string;
        readonly mimeType: string;
      };
      readonly context: CommandContext;
    }
  | { readonly _tag: "EndSession"; readonly sessionId: Id; readonly endedAt: Date; readonly context: CommandContext }
  | { readonly _tag: "DeleteSession"; readonly sessionId: Id; readonly context: CommandContext }
  /** Not a command on the log: `SessionAssembly.start`, which is harmless to repeat. */
  | { readonly _tag: "StartAssembly"; readonly sessionId: Id }
  /** Not a command on the log either: `LiveKit.deleteIngresses`, also harmless to repeat. */
  | { readonly _tag: "DeleteIngresses"; readonly room: string };

/** What the decision needs to know beyond the event itself. */
export interface WebhookFacts {
  /** The session whose id is the room's name, as the read models have it. Undefined when there is none. */
  readonly session: Pick<SessionDetailRecord, "status" | "recordedTracks"> | undefined;
  /**
   * Recordings of the room that have not finished. Only looked at for
   * `egress_ended` and `room_finished`. 0 when the media server is gone:
   * nothing can still be recording there.
   */
  readonly activeRecordings: number;
  /** The server's clock, for when a session starts and ends. */
  readonly nowMs: number;
}

/**
 * What to do with an ended session: wait while its room is still recording,
 * then assemble it, or delete it if the whole night recorded nothing (people
 * joined, published for a moment and left; there is nothing to watch).
 */
export const finishCommands = (
  eventId: string,
  sessionId: Id,
  facts: { readonly activeRecordings: number; readonly recordedTracks: number },
): ReadonlyArray<WebhookCommand> => {
  if (facts.activeRecordings > 0) return [];
  if (facts.recordedTracks === 0) return [{ _tag: "DeleteSession", sessionId, context: contextFor(eventId, "delete") }];
  return [{ _tag: "StartAssembly", sessionId }];
};

/** The track a finished egress recorded, or undefined when there is nothing usable to record. */
const recordedTrack = (event: LiveKitEvent, sessionId: Id): Extract<WebhookCommand, { _tag: "RecordTrack" }> | undefined => {
  const recording = event.recording;
  // An aborted or failed egress has no file: the track simply has no recording.
  if (recording === undefined || !recording.complete || recording.file === undefined) return undefined;
  const mimeType = mimeTypeOfFile(recording.file);
  if (mimeType === undefined || recording.startedAtMs === undefined) return undefined;
  return {
    _tag: "RecordTrack",
    sessionId,
    track: {
      trackId: feedIdFor(event.room, recording.trackSid),
      startedAt: new Date(recording.startedAtMs),
      // The event is sent when the egress ends, so its time stands in for a missing end.
      endedAt: new Date(recording.endedAtMs ?? event.createdAtMs),
      file: recording.file,
      mimeType,
    },
    context: contextFor(event.id, "record"),
  };
};

/** The commands one webhook leads to, in the order to send them. Empty for an event that changes nothing. */
export const commandsFor = (event: LiveKitEvent, facts: WebhookFacts): ReadonlyArray<WebhookCommand> => {
  // A room of ours is named with a session id. Anything else is not ours to record.
  const sessionId = sessionIdOfRoom(event.room);
  if (sessionId === undefined) return [];
  const { session } = facts;
  const now = new Date(facts.nowMs);

  switch (event.kind) {
    case "track_published": {
      if (event.track === undefined || event.participant === undefined) return [];
      // A person's own track, or one of a feed from OBS, which arrives as a
      // participant of its own (`feed:<user id>:<feed key>`).
      const feed = feedOfTrack(event.participant.identity, event.track, event.participant.name);
      // A source we do not record as a feed.
      if (feed === undefined) return [];
      // The night is over; a track published while the room closes belongs to nothing.
      if (session !== undefined && session.status !== "recording") return [];
      const publish: WebhookCommand = {
        _tag: "PublishFeed",
        sessionId,
        feed: {
          feedId: feedIdFor(event.room, event.track.sid),
          kind: feed.kind,
          // A feed from OBS belongs to the person who started it, not to its own participant.
          ownerUserId: ownerOfIdentity(event.participant.identity),
          ownerName: event.participant.name,
          label: feed.label,
        },
        context: contextFor(event.id, "publish"),
      };
      if (session !== undefined) return [publish];
      // The session starts with the first thing published, not when someone
      // joins: a room people only looked into leaves no session behind.
      return [
        { _tag: "StartSession", sessionId, title: sessionTitle(now), startedAt: now, context: contextFor(event.id, "start") },
        publish,
      ];
    }

    case "egress_ended": {
      // No session (it was deleted), or one already assembled: too late for this file.
      if (session === undefined || session.status === "ready") return [];
      const record = recordedTrack(event, sessionId);
      const commands: ReadonlyArray<WebhookCommand> = record === undefined ? [] : [record];
      if (session.status === "recording") return commands;
      // The session has ended. This may have been the last recording it was waiting for.
      const trackIds = new Set<string>(session.recordedTracks.map((track) => track.trackId));
      if (record !== undefined) trackIds.add(record.track.trackId);
      return [
        ...commands,
        ...finishCommands(event.id, sessionId, { activeRecordings: facts.activeRecordings, recordedTracks: trackIds.size }),
      ];
    }

    case "room_finished": {
      // The room is gone. An ingress left behind would let OBS reconnect, and
      // LiveKit would open a new room of the same name that records nothing.
      const tidy: WebhookCommand = { _tag: "DeleteIngresses", room: event.room };
      if (session === undefined || session.status === "ready") return [tidy];
      const finish = finishCommands(event.id, sessionId, {
        activeRecordings: facts.activeRecordings,
        recordedTracks: session.recordedTracks.length,
      });
      // Already ended by an admin: only the check for finished recordings is left.
      if (session.status !== "recording") return [tidy, ...finish];
      // Everyone left and LiveKit closed the room: that ends the night.
      return [tidy, { _tag: "EndSession", sessionId, endedAt: now, context: contextFor(event.id, "end") }, ...finish];
    }

    default:
      return [];
  }
};

const isFinish = (command: WebhookCommand): boolean =>
  command._tag === "StartAssembly" || command._tag === "DeleteSession";

/**
 * Sends one command. A command the log refuses (`Rejected`, `NotFound`) is
 * logged and passed over: it means the session has moved on (started by
 * another delivery, deleted by an admin), and sending the webhook again would
 * be refused again. Only a failure of the store itself is passed on, so the
 * webhook is answered with an error and LiveKit delivers it again.
 */
const send = (
  command: WebhookCommand,
): Effect.Effect<void, EventStoreError, SessionCommands | SessionAssembly | LiveKit> =>
  Effect.gen(function* () {
    const sessions = yield* SessionCommands;
    const assembly = yield* SessionAssembly;
    switch (command._tag) {
      case "DeleteIngresses":
        // Tidying up, never worth failing the webhook for. With the media
        // server gone there is nothing left to stream to anyway.
        return yield* (yield* LiveKit)
          .deleteIngresses(command.room)
          .pipe(Effect.catchTag("LiveKitUnavailable", (error) => Effect.logWarning("a room's ingresses were not deleted", error)));
      case "StartSession":
        return yield* sessions.start(
          { sessionId: command.sessionId, title: command.title, startedAt: command.startedAt },
          command.context,
        );
      case "PublishFeed":
        return yield* sessions.publishFeed(command.sessionId, command.feed, command.context);
      case "RecordTrack":
        return yield* sessions.recordTrack(command.sessionId, command.track, command.context);
      case "EndSession":
        return yield* sessions.end(command.sessionId, { endedAt: command.endedAt }, command.context);
      case "DeleteSession":
        return yield* sessions.delete(command.sessionId, command.context);
      case "StartAssembly":
        return yield* assembly.start(command.sessionId);
    }
  }).pipe(
    Effect.catchIf(
      (error): error is NotFound | Rejected => error instanceof NotFound || error instanceof Rejected,
      (error) => Effect.logWarning(`a LiveKit webhook's ${command._tag} was refused`, error),
    ),
  );

const sendAll = (commands: ReadonlyArray<WebhookCommand>) => Effect.forEach(commands, send, { discard: true });

/** The room's session, read after the projections have caught up with the commands of earlier webhooks. */
const sessionOf = (sessionId: Id) =>
  Effect.gen(function* () {
    const readModels = yield* ReadModels;
    yield* readModels.caughtUp;
    return yield* readModels.getSession(sessionId);
  });

const activeRecordingsIn = (room: string) =>
  Effect.gen(function* () {
    const livekit = yield* LiveKit;
    // The media server is torn down after a night (D6). If it is gone,
    // nothing is recording there any more.
    return yield* livekit.activeRecordings(room).pipe(Effect.catchTag("LiveKitUnavailable", () => Effect.succeed(0)));
  });

export interface HandleOptions {
  /**
   * How long to wait, once an ended session's room shows no recordings in
   * progress, before looking again and finishing the session. Recordings
   * stop within moments of each other when a room closes, and the
   * `egress_ended` of one that has just finished may still be on its way: at
   * that instant nothing is in progress, yet a track is still to be
   * recorded. Waiting a little lets it arrive, so assembly does not start
   * without it. 0 finishes at once (the tests do this).
   */
  readonly settleMs?: number;
}

export const DEFAULT_SETTLE_MS = 5000;

/** The event with this name for its participant, when it came without one. */
export const withOwnerName = (event: LiveKitEvent, name: string | undefined): LiveKitEvent =>
  event.participant === undefined || event.participant.name !== "" || !name
    ? event
    : { ...event, participant: { ...event.participant, name } };

/**
 * LiveKit's `track_published` webhook names the participant by identity only
 * (seen on a real server: the name is empty). The identity is the user's id,
 * or says whose feed it is, so the name comes from that user's player.
 */
const named = (event: LiveKitEvent) =>
  Effect.gen(function* () {
    if (event.kind !== "track_published" || event.participant === undefined || event.participant.name !== "") return event;
    const readModels = yield* ReadModels;
    const player = yield* readModels.getPlayerByUser(ownerOfIdentity(event.participant.identity));
    return withOwnerName(event, player?.displayName);
  });

/**
 * Handles one verified webhook: looks up what `commandsFor` needs and sends
 * what it decides. Safe to run twice for the same event.
 */
export const handleLiveKitEvent = (
  event: LiveKitEvent,
  options: HandleOptions = {},
): Effect.Effect<void, EventStoreError | ReadModelError, SessionCommands | SessionAssembly | ReadModels | LiveKit> =>
  Effect.gen(function* () {
    const sessionId = sessionIdOfRoom(event.room);
    const closing = event.kind === "egress_ended" || event.kind === "room_finished";
    if (sessionId === undefined || !(closing || event.kind === "track_published")) return;

    const commands = commandsFor(yield* named(event), {
      session: yield* sessionOf(sessionId),
      activeRecordings: closing ? yield* activeRecordingsIn(event.room) : 0,
      nowMs: yield* Clock.currentTimeMillis,
    });
    const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
    if (settleMs <= 0 || !commands.some(isFinish)) return yield* sendAll(commands);

    yield* sendAll(commands.filter((command) => !isFinish(command)));
    // Look again after the wait, and decide afresh from what is true then.
    // This outlives the request on purpose: the webhook is answered now.
    const finishLater = Effect.gen(function* () {
      yield* Effect.sleep(settleMs);
      const session = yield* sessionOf(sessionId);
      // Assembled or deleted in the meantime, or (not expected) recording again.
      if (session === undefined || session.status !== "assembling") return;
      yield* sendAll(
        finishCommands(event.id, sessionId, {
          activeRecordings: yield* activeRecordingsIn(event.room),
          recordedTracks: session.recordedTracks.length,
        }),
      );
    }).pipe(Effect.catchCause((cause) => Effect.logError("finishing a session after its recordings failed", cause)));
    yield* Effect.forkDetach(finishLater);
  });
