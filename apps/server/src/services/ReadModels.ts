/**
 * The read side: what the projections have built from the log.
 *
 * Records hold bucket keys, not URLs; the API turns keys into short-lived
 * links when it answers. Reads are eventually consistent: a command's events
 * reach these a moment after the command returns.
 */
import type { AssembledTrack, ClipLayout, Id, Marker, TrackKind } from "@smash-clips/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class ReadModelError extends Schema.TaggedError<ReadModelError>()("ReadModelError", {
  message: Schema.String,
}) {}

export interface SessionRecord {
  readonly id: Id;
  readonly title: string;
  /** ISO 8601. */
  readonly startedAt: string;
  readonly status: "recording" | "assembling" | "ready";
  readonly duration?: number;
  readonly moduleId?: string;
  readonly clipCount: number;
}

/** A finished recording of one feed, before assembly. */
export interface RecordedTrack {
  readonly trackId: Id;
  readonly kind: TrackKind;
  readonly label: string;
  readonly ownerUserId?: string;
  /** First and last recorded moment, ISO 8601, on the server clock. */
  readonly startedAt: string;
  readonly endedAt: string;
  /** Bucket key of the raw file. */
  readonly file: string;
  readonly mimeType: string;
}

export interface MatchRecord {
  readonly id: Id;
  readonly sessionId: Id;
  /** Seconds on the session's timeline. */
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly mode?: string;
  /** The file the match was cut into during its night (`MatchCutMade`): its bucket key and the stretch of the timeline it holds. */
  readonly cut?: { readonly file: string; readonly from: number; readonly to: number };
}

export interface SessionDetailRecord extends SessionRecord {
  /** Empty until the session is assembled. */
  readonly tracks: ReadonlyArray<AssembledTrack>;
  readonly markers: ReadonlyArray<Marker>;
  /** In order of start time. */
  readonly matches: ReadonlyArray<MatchRecord>;
  /** Every `TrackRecorded` so far, in order of start. What assembly works from. */
  readonly recordedTracks: ReadonlyArray<RecordedTrack>;
}

export interface ClipRecord {
  readonly id: Id;
  readonly sessionId: Id;
  readonly title: string;
  readonly status: "rendering" | "ready" | "failed";
  readonly start: number;
  readonly end: number;
  readonly layout: ClipLayout;
  readonly public: boolean;
  /** ISO 8601. */
  readonly createdAt: string;
  readonly createdByUserId: string;
  /** Bucket key of the rendered file, once ready. */
  readonly file?: string;
  readonly sizeBytes?: number;
  readonly failure?: string;
}

export interface PlayerRecord {
  readonly id: Id;
  readonly displayName: string;
  readonly userId?: string;
  readonly onlineNames: ReadonlyArray<{ readonly name: string; readonly moduleId: string }>;
}

export interface ReadModelsShape {
  /** Newest first. Deleted sessions are gone. */
  readonly listSessions: Effect.Effect<ReadonlyArray<SessionRecord>, ReadModelError>;
  readonly getSession: (id: Id) => Effect.Effect<SessionDetailRecord | undefined, ReadModelError>;
  /** Sessions with this status, oldest first. */
  readonly listSessionsWithStatus: (
    status: SessionRecord["status"],
  ) => Effect.Effect<ReadonlyArray<SessionRecord>, ReadModelError>;
  readonly getMatch: (id: Id) => Effect.Effect<MatchRecord | undefined, ReadModelError>;
  /** Newest first. */
  readonly listClips: (sessionId: Id) => Effect.Effect<ReadonlyArray<ClipRecord>, ReadModelError>;
  readonly getClip: (id: Id) => Effect.Effect<ClipRecord | undefined, ReadModelError>;
  /** Clips with this status across all sessions, oldest first. */
  readonly listClipsWithStatus: (
    status: ClipRecord["status"],
  ) => Effect.Effect<ReadonlyArray<ClipRecord>, ReadModelError>;
  readonly getPlayerByUser: (userId: string) => Effect.Effect<PlayerRecord | undefined, ReadModelError>;
  /**
   * Resolves once the projections have applied the log up to `globalSeq`, so
   * a handler can read its own write. Gives up (and resolves) after a short
   * timeout rather than hang a request.
   */
  readonly caughtUpTo: (globalSeq: number) => Effect.Effect<void>;
  /**
   * Resolves once the projections have applied everything in the log as of
   * this call. A handler calls it after a command, so that its own answer and
   * the client's next request both see the change. Like `caughtUpTo`, it
   * gives up after a short timeout rather than hang a request.
   */
  readonly caughtUp: Effect.Effect<void>;
}

export class ReadModels extends Context.Service<ReadModels, ReadModelsShape>()("SmashClips.ReadModels") {}
