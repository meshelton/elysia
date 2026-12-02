/** Events on a session's stream, written only by the Session entity. */
import * as Schema from "effect/Schema";
import { Id } from "../ids.ts";
import { MediaKey, Seconds, Timestamp, Title, TrackKind } from "./common.ts";
import { defineEvent } from "./define.ts";

export const SessionStarted = defineEvent("SessionStarted", {
  schema: Schema.Struct({
    sessionId: Id,
    title: Title,
    /**
     * The session's time zero. Every position on the session's timeline
     * (markers, matches, track offsets) is seconds after this moment.
     */
    startedAt: Timestamp,
    /** The game module for the night, e.g. `smash`. Absent: no module. */
    moduleId: Schema.optionalKey(Schema.String),
  }),
});

export const ParticipantJoined = defineEvent("ParticipantJoined", {
  schema: Schema.Struct({ userId: Schema.String, name: Schema.String, joinedAt: Timestamp }),
});

/**
 * Someone started publishing a camera, a microphone or a game feed in the
 * live room. The recording of it arrives later as `TrackRecorded` with
 * `trackId` equal to this `feedId`, once the feed stops.
 */
export const FeedPublished = defineEvent("FeedPublished", {
  schema: Schema.Struct({
    feedId: Id,
    kind: TrackKind,
    /** The user the feed belongs to. */
    ownerUserId: Schema.String,
    /** The owner's display name when they published, for labels. */
    ownerName: Schema.String,
    /** Shown in the viewer, e.g. `Sam` for a camera or `Switch` for a game feed. */
    label: Schema.String,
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

/** One track of an assembled session. */
export const AssembledTrack = Schema.Struct({
  trackId: Id,
  kind: TrackKind,
  label: Schema.String,
  ownerUserId: Schema.optionalKey(Schema.String),
  /**
   * Where the track's first frame sits on the session's timeline, in seconds
   * after the session's time zero. A track that was recording when the
   * session started is at 0; a camera that joined a minute in is at 60.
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
    /** The game track the viewer opens on. */
    referenceTrackId: Id,
    tracks: Schema.Array(AssembledTrack),
  }),
});

/**
 * An admin had an assembled session assembled again from its recordings as
 * they are now: each measured afresh, its preview made again. The tracks and
 * length replace those of `SessionAssembled` (or of an earlier
 * reassembly); markers, matches and clips are untouched. `requestedByUserId`
 * is the admin who asked.
 */
export const SessionReassembled = defineEvent("SessionReassembled", {
  schema: Schema.Struct({
    requestedByUserId: Schema.String,
    duration: Seconds,
    referenceTrackId: Id,
    tracks: Schema.Array(AssembledTrack),
  }),
});

export const SessionRenamed = defineEvent("SessionRenamed", {
  schema: Schema.Struct({ title: Title }),
});

/**
 * The night turned out to be a night of this game. A live session starts
 * with no module; the first observations from a module's detector name it.
 */
export const SessionModuleSet = defineEvent("SessionModuleSet", {
  schema: Schema.Struct({ moduleId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)) }),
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
  SessionModuleSet,
  SessionDeleted,
  SessionReassembled,
] as const;
