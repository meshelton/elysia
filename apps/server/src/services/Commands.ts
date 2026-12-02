/**
 * The write side: every change to a session, clip or player goes through
 * one of these commands, which decides which events (if any) to record.
 *
 * The API and workflows depend on these interfaces only. Behind them is the
 * same plain logic in two wrappings: called directly on the event store (in
 * tests and small tools), or behind a cluster entity that handles one
 * message at a time per id (in production).
 *
 * Every command takes an optional idempotency key. Sending the same command
 * with the same key again changes nothing and succeeds.
 */
import type { AssembledTrack, Cause, ClipLayout, Id, TrackKind } from "@smash-clips/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { EventStoreError } from "./EventStore.ts";

/** The thing does not exist, or has been deleted. */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  kind: Schema.Literals(["session", "clip", "player", "match"]),
  id: Schema.String,
}) {}

/** The command makes no sense in the thing's current state, e.g. rendering a clip twice. */
export class Rejected extends Schema.TaggedError<Rejected>()("Rejected", {
  reason: Schema.String,
}) {}

export type CommandError = NotFound | Rejected | EventStoreError;

/** Who is asking, and the key that makes a retry harmless. */
export interface CommandContext {
  readonly cause: Cause;
  readonly idempotencyKey?: string;
}

export interface SessionCommandsShape {
  readonly start: (
    input: { sessionId: Id; title: string; startedAt: Date; moduleId?: string },
    context: CommandContext,
  ) => Effect.Effect<void, Rejected | EventStoreError>;
  /**
   * A feed started in the live room. Starts nothing by itself: the session
   * must exist. Publishing the same feed id again records nothing.
   */
  readonly publishFeed: (
    sessionId: Id,
    input: { feedId: Id; kind: TrackKind; ownerUserId: string; ownerName: string; label: string },
    context: CommandContext,
  ) => Effect.Effect<void, CommandError>;
  /**
   * A finished recording. `kind`, `label` and `ownerUserId` may be left out
   * when a feed was published with `feedId` equal to this `trackId`: they are
   * then taken from that feed. Without such a feed, leaving out `kind` or
   * `label` is `Rejected`.
   */
  readonly recordTrack: (
    sessionId: Id,
    input: {
      trackId: Id;
      kind?: TrackKind;
      label?: string;
      ownerUserId?: string;
      startedAt: Date;
      endedAt: Date;
      file: string;
      mimeType: string;
    },
    context: CommandContext,
  ) => Effect.Effect<void, CommandError>;
  /** `at` is seconds on the session's timeline. Returns the new marker's id. */
  readonly addMarker: (
    sessionId: Id,
    input: { at: number; label: string; source: "user" | "detector" | "seed" },
    context: CommandContext,
  ) => Effect.Effect<Id, CommandError>;
  readonly end: (sessionId: Id, input: { endedAt: Date }, context: CommandContext) => Effect.Effect<void, CommandError>;
  readonly assemble: (
    sessionId: Id,
    input: { duration: number; referenceTrackId: Id; tracks: ReadonlyArray<AssembledTrack> },
    context: CommandContext,
  ) => Effect.Effect<void, CommandError>;
  /** An assembled session assembled again (`SessionReassembled`). Only its tracks and length change. */
  readonly reassemble: (
    sessionId: Id,
    input: { requestedByUserId: string; duration: number; referenceTrackId: Id; tracks: ReadonlyArray<AssembledTrack> },
    context: CommandContext,
  ) => Effect.Effect<void, CommandError>;
  readonly rename: (sessionId: Id, input: { title: string }, context: CommandContext) => Effect.Effect<void, CommandError>;
  readonly delete: (sessionId: Id, context: CommandContext) => Effect.Effect<void, CommandError>;
}

export class SessionCommands extends Context.Service<SessionCommands, SessionCommandsShape>()(
  "SmashClips.SessionCommands",
) {}

export interface ClipCommandsShape {
  /** Records the request. Rendering is started separately, by `ClipRendering`. */
  readonly request: (
    input: {
      clipId: Id;
      sessionId: Id;
      title: string;
      start: number;
      end: number;
      layout: ClipLayout;
      requestedByUserId: string;
    },
    context: CommandContext,
  ) => Effect.Effect<void, Rejected | EventStoreError>;
  readonly complete: (
    clipId: Id,
    input: { file: string; duration: number; sizeBytes: number; width: number; height: number },
    context: CommandContext,
  ) => Effect.Effect<void, CommandError>;
  readonly fail: (clipId: Id, input: { reason: string }, context: CommandContext) => Effect.Effect<void, CommandError>;
  readonly rename: (clipId: Id, input: { title: string }, context: CommandContext) => Effect.Effect<void, CommandError>;
  readonly setVisibility: (
    clipId: Id,
    input: { public: boolean },
    context: CommandContext,
  ) => Effect.Effect<void, CommandError>;
  readonly delete: (clipId: Id, context: CommandContext) => Effect.Effect<void, CommandError>;
}

export class ClipCommands extends Context.Service<ClipCommands, ClipCommandsShape>()("SmashClips.ClipCommands") {}

export interface MatchCommandsShape {
  /** `startedAt` is seconds on the session's timeline. */
  readonly start: (
    input: { matchId: Id; sessionId: Id; startedAt: number; mode?: string },
    context: CommandContext,
  ) => Effect.Effect<void, Rejected | EventStoreError>;
  /** `endedAt` must be after the match's start. Ending an ended match is `Rejected`. */
  readonly end: (matchId: Id, input: { endedAt: number }, context: CommandContext) => Effect.Effect<void, CommandError>;
  /**
   * Records that an ended match was cut into a file of its own (`file` is its
   * bucket key; `from` and `to` are on the session's timeline). Give an
   * idempotency key: the same cut recorded twice is one fact.
   */
  readonly recordCut: (
    matchId: Id,
    input: { sessionId: Id; file: string; from: number; to: number; madeAt: Date },
    context: CommandContext,
  ) => Effect.Effect<void, CommandError>;
}

export class MatchCommands extends Context.Service<MatchCommands, MatchCommandsShape>()("SmashClips.MatchCommands") {}

export interface PlayerCommandsShape {
  readonly register: (
    input: { playerId: Id; displayName: string; userId?: string },
    context: CommandContext,
  ) => Effect.Effect<void, Rejected | EventStoreError>;
  readonly linkOnlineName: (
    playerId: Id,
    input: { name: string; moduleId: string },
    context: CommandContext,
  ) => Effect.Effect<void, CommandError>;
  readonly merge: (playerId: Id, input: { intoPlayerId: Id }, context: CommandContext) => Effect.Effect<void, CommandError>;
}

export class PlayerCommands extends Context.Service<PlayerCommands, PlayerCommandsShape>()(
  "SmashClips.PlayerCommands",
) {}
