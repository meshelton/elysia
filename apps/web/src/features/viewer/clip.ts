/** Building, checking and following a clip request. */
import type { ClipLayout, ClipRequest, ClipSummary, Id } from "@smash-clips/core";
import { isNotFound } from "./errors.ts";
import { MAX_BOXES, type Placement } from "./placement.ts";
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
  if (layout.cams.length > MAX_BOXES) {
    return `A clip can have at most ${MAX_BOXES} boxes (cameras and small game pictures); this one has ${layout.cams.length}. Untick some first.`;
  }
  if (layout.gameTrackId === undefined && layout.cams.length === 0 && layout.audioTrackIds.length === 0) {
    return "Pick at least one thing to include.";
  }
  return undefined;
};

/**
 * The layout as it is on screen. `cams` are the boxes (cameras, and game
 * feeds drawn as boxes) in drawing order (the last is on top), and only the
 * ones switched on go into the clip.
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

/** The longest a render is waited for. Generous for the longest clip; past it something is stuck. */
export const POLL_LIMIT_MS = 20 * 60 * 1000;

export type PollResult =
  /** The clip is ready or failed. */
  | { readonly kind: "finished"; readonly clip: ClipSummary }
  /** The API says the clip does not exist: it was deleted while it rendered. */
  | { readonly kind: "deleted" }
  /** Still rendering after `limitMs`. Asking on forever helps nobody. */
  | { readonly kind: "timedOut" }
  /** `signal` aborted first. */
  | { readonly kind: "aborted" };

/**
 * Ask for a clip again and again until it is no longer rendering.
 *
 * A few failed requests in a row are ridden out (the network blinks); more
 * than `maxErrors` and it rejects with the last error. Two failures are not
 * blips and end it at once: "not found" (the clip was deleted) and anything
 * `fatal` says cannot get better by asking again (a sign-in that ended).
 *
 * `get` may resolve with undefined for an answer that should not be used
 * (the clip was changed here after the question was sent); it is asked again.
 */
export const pollClip = async (options: {
  readonly get: () => Promise<ClipSummary | undefined>;
  readonly intervalMs: number;
  readonly signal: AbortSignal;
  readonly maxErrors?: number;
  readonly limitMs?: number;
  readonly now?: () => number;
  readonly fatal?: (error: unknown) => boolean;
}): Promise<PollResult> => {
  const { get, intervalMs, signal, maxErrors = 5, limitMs = POLL_LIMIT_MS, now = Date.now, fatal } = options;
  const startedAt = now();
  let errors = 0;
  for (;;) {
    await wait(intervalMs, signal);
    if (signal.aborted) return { kind: "aborted" };
    try {
      const clip = await get();
      errors = 0;
      if (clip !== undefined && clip.status !== "rendering") return { kind: "finished", clip };
    } catch (error) {
      if (isNotFound(error)) return { kind: "deleted" };
      errors += 1;
      if (errors > maxErrors || fatal?.(error) === true) throw error;
    }
    if (now() - startedAt >= limitMs) return { kind: "timedOut" };
  }
};
