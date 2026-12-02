/**
 * Turning read-model records into what the API returns.
 *
 * Records hold bucket keys. Nothing here copies a record through as it is:
 * every answer is built field by field, so a key (or any other internal
 * field, like a track's owner or a clip's layout) can only reach a client if
 * someone adds it here on purpose.
 *
 * The functions are pure. Links are made by a `link` function the caller
 * supplies (in the server, `MediaStore.urlFor`).
 */
import {
  Timestamp,
  type AdminOverview,
  type AssembledTrack,
  type ClipLayout,
  type ClipRequest,
  type ClipSummary,
  type Highlight,
  type Match,
  type PublicClip,
  type Id,
  type SessionDetail,
  type SessionSummary,
  type TrackView,
} from "@smash-clips/core";
import * as Effect from "effect/Effect";
import type { MediaObject } from "../services/MediaStore.ts";
import type { ClipRecord, MatchRecord, SessionDetailRecord, SessionRecord } from "../services/ReadModels.ts";

/** Makes a short-lived link for a bucket key. With `downloadAs`, the browser saves the file under that name. */
export type Link<E> = (key: string, options?: { readonly downloadAs?: string }) => Effect.Effect<string, E>;

/** A file name for a downloaded clip: its title, made safe, or `clip` when nothing is left. */
export const downloadName = (title: string): string => {
  const safe = title.replace(/[^\p{L}\p{N} ._-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return `${safe === "" ? "clip" : safe}.mp4`;
};

export const sessionSummary = (record: SessionRecord): SessionSummary => ({
  id: record.id,
  title: record.title,
  startedAt: Timestamp.make(record.startedAt),
  status: record.status,
  ...(record.duration === undefined ? {} : { duration: record.duration }),
  ...(record.moduleId === undefined ? {} : { moduleId: record.moduleId }),
  clipCount: record.clipCount,
});

export const trackView = <E>(track: AssembledTrack, link: Link<E>): Effect.Effect<TrackView, E> =>
  Effect.gen(function* () {
    // Mics have no preview: their audio is mixed into the game preview.
    const previewUrl = track.preview === undefined ? undefined : yield* link(track.preview);
    return {
      trackId: track.trackId,
      kind: track.kind,
      label: track.label,
      offset: track.offset,
      ...(previewUrl === undefined ? {} : { previewUrl }),
      ...(track.width === undefined ? {} : { width: track.width }),
      ...(track.height === undefined ? {} : { height: track.height }),
      ...(track.fps === undefined ? {} : { fps: track.fps }),
      hasAudio: track.hasAudio,
    };
  });

/** A match, with a link to the file it was cut into during its night when there is one (`MatchCutMade`). */
export const matchView = <E>(match: MatchRecord, link: Link<E>): Effect.Effect<Match, E> =>
  Effect.gen(function* () {
    const cut = match.cut === undefined ? undefined : { url: yield* link(match.cut.file), from: match.cut.from, to: match.cut.to };
    return {
      id: match.id,
      sessionId: match.sessionId,
      startedAt: match.startedAt,
      ...(match.endedAt === undefined ? {} : { endedAt: match.endedAt }),
      ...(match.mode === undefined ? {} : { mode: match.mode }),
      ...(cut === undefined ? {} : { cut }),
    };
  });

export const clipSummary = <E>(record: ClipRecord, link: Link<E>): Effect.Effect<ClipSummary, E> =>
  Effect.gen(function* () {
    // Only a finished clip has a file worth linking to.
    const ready = record.status === "ready" && record.file !== undefined ? record.file : undefined;
    const url = ready === undefined ? undefined : yield* link(ready);
    const downloadUrl =
      ready === undefined ? undefined : yield* link(ready, { downloadAs: downloadName(record.title) });
    return {
      id: record.id,
      sessionId: record.sessionId,
      title: record.title,
      status: record.status,
      start: record.start,
      end: record.end,
      public: record.public,
      createdAt: Timestamp.make(record.createdAt),
      createdByUserId: record.createdByUserId,
      ...(url === undefined ? {} : { url }),
      ...(downloadUrl === undefined ? {} : { downloadUrl }),
      ...(record.sizeBytes === undefined ? {} : { sizeBytes: record.sizeBytes }),
      ...(record.failure === undefined ? {} : { failure: record.failure }),
    };
  });

/**
 * A clip as someone with only its share link sees it: enough to watch and
 * download it. Who made it, which session it is from and why a render failed
 * are for members.
 */
export const publicClip = (clip: ClipSummary): PublicClip => ({
  id: clip.id,
  title: clip.title,
  status: clip.status,
  ...(clip.url === undefined ? {} : { url: clip.url }),
  ...(clip.downloadUrl === undefined ? {} : { downloadUrl: clip.downloadUrl }),
});

export const sessionDetail = <E>(
  record: SessionDetailRecord,
  clips: ReadonlyArray<ClipRecord>,
  link: Link<E>,
  /** From the session's game module (`Highlights`). */
  highlights: ReadonlyArray<Highlight> = [],
): Effect.Effect<SessionDetail, E> =>
  Effect.gen(function* () {
    const tracks = yield* Effect.forEach(record.tracks, (track) => trackView(track, link), { concurrency: 8 });
    const clipViews = yield* Effect.forEach(clips, (clip) => clipSummary(clip, link), { concurrency: 8 });
    return {
      ...sessionSummary(record),
      tracks,
      matches: yield* Effect.forEach(record.matches, (match) => matchView(match, link), { concurrency: 8 }),
      markers: record.markers.map((marker) => ({
        markerId: marker.markerId,
        at: marker.at,
        label: marker.label,
        source: marker.source,
      })),
      clips: clipViews,
      highlights: highlights
        // A highlight the session's timeline cannot hold (a negative time out of bad data) is left out.
        .filter((highlight) => Number.isFinite(highlight.at) && highlight.at >= 0)
        .map((highlight) => ({ at: highlight.at, label: highlight.label, trackIds: [...highlight.trackIds] })),
    };
  });

/**
 * The answer to a clip request, before any projection has seen it: the clip
 * exists and is rendering. Built from the request itself so the client gets
 * an answer at once.
 */
export const requestedClip = (input: {
  clipId: Id;
  sessionId: Id;
  request: ClipRequest;
  userId: string;
  now: Date;
}): ClipSummary => ({
  id: input.clipId,
  sessionId: input.sessionId,
  title: input.request.title,
  status: "rendering",
  start: input.request.start,
  end: input.request.end,
  public: false,
  createdAt: Timestamp.make(input.now.toISOString()),
  createdByUserId: input.userId,
});

/** Every track id a layout names. */
export const layoutTrackIds = (layout: ClipLayout): ReadonlyArray<Id> => [
  ...(layout.gameTrackId === undefined ? [] : [layout.gameTrackId]),
  ...layout.cams.map((cam) => cam.trackId),
  ...layout.audioTrackIds,
];

/** The track ids a layout names that are not tracks of the session. Empty when the layout is fine. */
export const tracksOutsideSession = (layout: ClipLayout, tracks: ReadonlyArray<AssembledTrack>): ReadonlyArray<Id> => {
  const known = new Set<string>(tracks.map((track) => track.trackId));
  return layoutTrackIds(layout).filter((trackId) => !known.has(trackId));
};

export const totalSize = (objects: ReadonlyArray<MediaObject>): number =>
  objects.reduce((sum, object) => sum + object.sizeBytes, 0);

/**
 * The admin page's storage table. A session's size is its own folder
 * (originals and previews); its clips are counted separately, and the total
 * is everything listed.
 */
export const storageOverview = (
  sessions: ReadonlyArray<{
    record: SessionRecord;
    sizeBytes: number;
    clips: ReadonlyArray<{ record: ClipRecord; sizeBytes: number }>;
  }>,
): AdminOverview => ({
  totalBytes: sessions.reduce(
    (sum, session) => sum + session.sizeBytes + session.clips.reduce((clipSum, clip) => clipSum + clip.sizeBytes, 0),
    0,
  ),
  sessions: sessions.map((session) => ({
    id: session.record.id,
    title: session.record.title,
    startedAt: Timestamp.make(session.record.startedAt),
    sizeBytes: session.sizeBytes,
    clips: session.clips.map((clip) => ({ id: clip.record.id, title: clip.record.title, sizeBytes: clip.sizeBytes })),
  })),
});
