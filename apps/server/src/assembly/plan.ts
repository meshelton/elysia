/**
 * The decisions of session assembly, as plain functions: where each recorded
 * track sits on the session's timeline, which tracks get a browser preview,
 * what goes into a game preview's audio mix, and how long the session is.
 *
 * Nothing here runs ffmpeg or touches storage, so the timing maths can be
 * tested on their own.
 */
import type { AssembledTrack, Id } from "@smash-clips/core";
import type { MediaInfo } from "../seed/ffmpeg.ts";
import type { RecordedTrack } from "../services/ReadModels.ts";

/** A recorded track together with what ffprobe found in its file. */
export interface MeasuredTrack {
  readonly recorded: RecordedTrack;
  readonly info: MediaInfo;
}

/**
 * Which preview a track gets.
 *   - `game`: a game feed's picture, with the whole session's sound mixed in.
 *   - `camera`: a silent camera picture.
 *   - `none`: sound only (a mic, or a game feed's separate audio track). The
 *     viewer hears these through the game preview's mix.
 */
export type PreviewKind = "game" | "camera" | "none";

export const previewKindOf = (kind: RecordedTrack["kind"], info: MediaInfo): PreviewKind =>
  info.video === undefined ? "none" : kind === "game" ? "game" : kind === "camera" ? "camera" : "none";

/** A track placed on the session's timeline. */
export interface PlacedTrack {
  readonly recorded: RecordedTrack;
  readonly info: MediaInfo;
  /** Seconds after the session's time zero at which the file's first frame sits. */
  readonly offset: number;
  readonly previewKind: PreviewKind;
}

/**
 * Seconds from the session's start to the track's first recorded moment.
 *
 * A track cannot sit before time zero on the timeline, so one that somehow
 * started before the session (clocks, or a recording that was already
 * running) is put at 0. A time that cannot be read is also treated as 0
 * rather than poisoning the whole session with a NaN.
 */
export const offsetOf = (sessionStartedAt: string, trackStartedAt: string): number => {
  const seconds = (Date.parse(trackStartedAt) - Date.parse(sessionStartedAt)) / 1000;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
};

/**
 * True when the file holds something assembly can use. A file with neither
 * picture nor sound, or of no length, is treated like an unreadable one.
 */
export const isUsable = (info: MediaInfo): boolean =>
  info.duration > 0 && (info.video !== undefined || info.audio.length > 0);

export const placeTrack = (sessionStartedAt: string, measured: MeasuredTrack): PlacedTrack => ({
  recorded: measured.recorded,
  info: measured.info,
  offset: offsetOf(sessionStartedAt, measured.recorded.startedAt),
  previewKind: previewKindOf(measured.recorded.kind, measured.info),
});

/** One sound source of a game preview's mix. */
export interface MixSource {
  readonly trackId: Id;
  /** Seconds the source is shifted against the game picture: positive starts later, negative earlier. */
  readonly offset: number;
  /** True for the game track's own sound, which ffmpeg already has open as the picture's input. */
  readonly own: boolean;
}

/**
 * The sound that goes under one game picture: every track of the session
 * that has audio, each shifted to where it sits relative to this picture.
 *
 * A source that ended before the picture starts, or starts after it ends,
 * would add nothing, so it is left out instead of being opened.
 */
export const mixFor = (game: PlacedTrack, tracks: ReadonlyArray<PlacedTrack>): ReadonlyArray<MixSource> =>
  tracks
    .filter((track) => track.info.audio.length > 0)
    .map((track) => ({ track, offset: track.offset - game.offset }))
    .filter(({ track, offset }) => offset < game.info.duration && offset + track.info.duration > 0)
    .map(({ track, offset }) => ({
      trackId: track.recorded.trackId,
      offset,
      own: track.recorded.trackId === game.recorded.trackId,
    }));

/** The track as `SessionAssembled` records it. `preview` is the key the preview was written to, if one was made. */
export const toAssembledTrack = (track: PlacedTrack, preview: string | undefined): AssembledTrack => ({
  trackId: track.recorded.trackId,
  kind: track.recorded.kind,
  label: track.recorded.label,
  ...(track.recorded.ownerUserId === undefined ? {} : { ownerUserId: track.recorded.ownerUserId }),
  offset: track.offset,
  // The raw recording stays where the recorder put it: nothing is copied.
  original: track.recorded.file,
  ...(preview === undefined ? {} : { preview }),
  ...(track.info.video === undefined
    ? {}
    : {
        // ffprobe gives whole numbers; rounding only guards the schema.
        width: Math.round(track.info.video.width),
        height: Math.round(track.info.video.height),
        fps: track.info.video.fps,
      }),
  hasAudio: track.info.audio.length > 0,
});

/** The session ends when its last track does. */
export const sessionDuration = (tracks: ReadonlyArray<PlacedTrack>): number =>
  tracks.reduce((latest, track) => Math.max(latest, track.offset + track.info.duration), 0);

/**
 * The track the viewer opens on: the first game picture, or failing that
 * (a night with no game feed) the first track. Undefined only for no tracks.
 */
export const referenceTrackOf = (tracks: ReadonlyArray<PlacedTrack>): Id | undefined =>
  (tracks.find((track) => track.previewKind === "game") ?? tracks[0])?.recorded.trackId;

/** The key that makes recording the same session's assembly twice record it once. */
export const assemblyIdempotencyKey = (sessionId: string): string => `session-assembly:${sessionId}`;
