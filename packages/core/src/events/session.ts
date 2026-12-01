/** Events on a session's stream, written only by the Session entity. */
import * as Schema from "effect/Schema";
import { Id } from "../ids.ts";
import { MediaKey, Seconds, Timestamp, Title, TrackKind } from "./common.ts";
import { defineEvent } from "./define.ts";

export const SessionStarted = defineEvent("SessionStarted", {
  schema: Schema.Struct({
    sessionId: Id,
    title: Title,
    startedAt: Timestamp,
    /** The game module for the night, e.g. `smash`. Absent: no module. */
    moduleId: Schema.optionalKey(Schema.String),
  }),
});

export const ParticipantJoined = defineEvent("ParticipantJoined", {
  schema: Schema.Struct({ userId: Schema.String, name: Schema.String, joinedAt: Timestamp }),
});

export const FeedPublished = defineEvent("FeedPublished", {
  schema: Schema.Struct({
    feedId: Id,
    kind: TrackKind,
    /** The user the feed belongs to. */
    ownerUserId: Schema.String,
    publishedAt: Timestamp,
  }),
});

/** One recorded file. A reconnect publishes a new track, so one person can have several. */
export const TrackRecorded = defineEvent("TrackRecorded", {
  schema: Schema.Struct({
    trackId: Id,
    kind: TrackKind,
    ownerUserId: Schema.optionalKey(Schema.String),
    /** Shown in the viewer, e.g. the person's name. */
    label: Schema.String,
    /** First and last recorded moment, on the server clock. */
    startedAt: Timestamp,
    endedAt: Timestamp,
    file: MediaKey,
    mimeType: Schema.String,
  }),
});

export const MarkerAdded = defineEvent("MarkerAdded", {
  schema: Schema.Struct({
    markerId: Id,
    at: Seconds,
    label: Schema.String.check(Schema.isMaxLength(100)),
    /** A person pressing "Clip that!", a detector, or generated test data. */
    source: Schema.Literals(["user", "detector", "seed"]),
  }),
});

export const SessionEnded = defineEvent("SessionEnded", {
  schema: Schema.Struct({ endedAt: Timestamp }),
});

/** One full-length track of an assembled session. */
export const AssembledTrack = Schema.Struct({
  trackId: Id,
  kind: TrackKind,
  label: Schema.String,
  ownerUserId: Schema.optionalKey(Schema.String),
  /**
   * Fine-tuning only: seconds this track is shifted against the session's
   * timeline. Tracks already share the server clock, so this is normally 0.
   */
  offset: Schema.Finite,
  original: MediaKey,
  /** Light browser preview. Mics have none: their audio is mixed into the game preview. */
  preview: Schema.optionalKey(MediaKey),
  width: Schema.optionalKey(Schema.Int),
  height: Schema.optionalKey(Schema.Int),
  fps: Schema.optionalKey(Schema.Finite),
  /** True when the original has an audio stream. */
  hasAudio: Schema.Boolean,
});
export type AssembledTrack = typeof AssembledTrack.Type;

/** The session is ready to watch: originals joined, previews made. */
export const SessionAssembled = defineEvent("SessionAssembled", {
  schema: Schema.Struct({
    duration: Seconds,
    /** The track whose start is the session's time zero. */
    referenceTrackId: Id,
    tracks: Schema.Array(AssembledTrack),
  }),
});

export const SessionRenamed = defineEvent("SessionRenamed", {
  schema: Schema.Struct({ title: Title }),
});

/** The session and its media are gone. Its stream accepts nothing after this. */
export const SessionDeleted = defineEvent("SessionDeleted", {
  schema: Schema.Struct({}),
});

export const sessionEvents = [
  SessionStarted,
  ParticipantJoined,
  FeedPublished,
  TrackRecorded,
  MarkerAdded,
  SessionEnded,
  SessionAssembled,
  SessionRenamed,
  SessionDeleted,
] as const;
