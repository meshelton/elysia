/** Building, checking and following a clip request. */
import type { ClipLayout, ClipRequest, ClipSummary, Id } from "@smash-clips/core";
import { MAX_CAMS, type Placement } from "./placement.ts";
import { formatTime } from "./time.ts";

/** Longer clips are refused before they are sent. */
export const MAX_CLIP_SECONDS = 600;

/** In and Out never cross when dragged on the timeline. */
export const MIN_GAP = 0.05;

export interface ClipDraft {
  readonly inPoint: number | null;
  readonly outPoint: number | null;
  readonly layout: ClipLayout;
}

/** Why this clip cannot be requested, in words for the user, or undefined when it can. */
export const validateClip = (draft: ClipDraft): string | undefined => {
  const { inPoint, outPoint, layout } = draft;
  if (inPoint === null || outPoint === null) return "Set an In and an Out point first.";
  if (!(outPoint > inPoint)) return "Out must be after In.";
  if (outPoint - inPoint > MAX_CLIP_SECONDS) return `Clips can be at most ${MAX_CLIP_SECONDS / 60} minutes.`;
  if (layout.cams.length > MAX_CAMS) return `A clip can have at most ${MAX_CAMS} cameras.`;
  if (layout.gameTrackId === undefined && layout.cams.length === 0 && layout.audioTrackIds.length === 0) {
    return "Pick at least one thing to include.";
  }
  return undefined;
};

/**
 * The layout as it is on screen. `cams` are in drawing order (the last is on
 * top), and only the ones switched on go into the clip.
 */
export const buildLayout = (input: {
  readonly gameTrackId: Id | undefined;
  readonly cams: ReadonlyArray<{ readonly trackId: Id; readonly on: boolean; readonly placement: Placement }>;
  readonly audioTrackIds: ReadonlyArray<Id>;
}): ClipLayout => ({
  ...(input.gameTrackId === undefined ? {} : { gameTrackId: input.gameTrackId }),
  cams: input.cams.filter((cam) => cam.on).map((cam) => ({ trackId: cam.trackId, ...cam.placement })),
  audioTrackIds: [...input.audioTrackIds],
});

/** The API needs a title; an empty box gets one that says where the clip is from. */
export const clipTitle = (typed: string, start: number): string =>
  typed.trim().slice(0, 100) || `Clip at ${formatTime(start, false)}`;

export const buildRequest = (typedTitle: string, start: number, end: number, layout: ClipLayout): ClipRequest => ({
  title: clipTitle(typedTitle, start),
  start,
  end,
  layout,
});

/** Dragging the In handle to `time`: it stops just short of Out and at the start. */
export const dragInPoint = (time: number, outPoint: number | null): number =>
  Math.max(0, outPoint === null ? time : Math.min(time, outPoint - MIN_GAP));

/** Dragging the Out handle to `time`: it stops just after In and at the end. */
export const dragOutPoint = (time: number, inPoint: number | null, total: number): number =>
  Math.min(total, inPoint === null ? time : Math.max(time, inPoint + MIN_GAP));

/** A clip's share link on this site. */
export const shareUrl = (path: string, origin: string): string => new URL(path, origin).href;

/** A clip's state in words. */
export const describeStatus = (clip: Pick<ClipSummary, "status" | "failure">): string => {
  if (clip.status === "rendering") return "Rendering…";
  if (clip.status === "ready") return "Ready";
  return clip.failure ? `Failed: ${clip.failure}` : "Failed";
};

const wait = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });

/**
 * Ask for a clip again and again until it is no longer rendering.
 * Resolves with the finished clip (ready or failed), or undefined when
 * `signal` aborts first. A few failed requests in a row are ridden out (the
 * network blinks); more than `maxErrors` and it rejects with the last error.
 */
export const pollClip = async (options: {
  readonly get: () => Promise<ClipSummary>;
  readonly intervalMs: number;
  readonly signal: AbortSignal;
  readonly maxErrors?: number;
}): Promise<ClipSummary | undefined> => {
  const { get, intervalMs, signal, maxErrors = 5 } = options;
  let errors = 0;
  for (;;) {
    await wait(intervalMs, signal);
    if (signal.aborted) return undefined;
    try {
      const clip = await get();
      errors = 0;
      if (clip.status !== "rendering") return clip;
    } catch (error) {
      errors += 1;
      if (errors > maxErrors) throw error;
    }
  }
};
