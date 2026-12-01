/**
 * Where cameras sit over the game picture.
 *
 * A placement is in fractions of the frame, exactly as the clip request
 * carries it (`CamPlacement` in `@smash-clips/core`): `x`, `y` are the
 * top-left corner and `w` the width. The height follows from the camera's
 * shape. Because the frame on screen has the game video's shape, what you
 * see is what the clip gets.
 */

export interface Placement {
  readonly x: number;
  readonly y: number;
  readonly w: number;
}

/** A size in pixels (the frame on screen). */
export interface Box {
  readonly width: number;
  readonly height: number;
}

/** The ranges the contract accepts. A request outside them is refused by the server. */
export const LIMITS = { x: [-1, 1], y: [-1, 1], w: [0.02, 1] } as const;

/** The clip takes at most this many cameras. */
export const MAX_CAMS = 5;

/** Dragging never makes a camera narrower than this: smaller is too hard to grab again. */
const MIN_DRAG_WIDTH = 0.06;
/** Dragging always leaves this much of the frame's width or height covered, so a camera cannot be lost off the edge. */
const KEEP_ON_SCREEN = 0.05;

const clamp = (value: number, [min, max]: readonly [number, number]): number => Math.min(max, Math.max(min, value));

export const clampPlacement = (p: Placement): Placement => ({
  x: clamp(p.x, LIMITS.x),
  y: clamp(p.y, LIMITS.y),
  w: clamp(p.w, LIMITS.w),
});

/**
 * A camera's height as a fraction of the frame's height.
 * `aspect` is the camera's height divided by its width.
 */
export const heightFraction = (w: number, aspect: number, box: Box): number =>
  box.height > 0 ? (w * box.width * aspect) / box.height : 0;

/** The camera's rectangle on screen, in pixels from the frame's top-left corner. */
export const placementToPixels = (p: Placement, box: Box, aspect: number) => ({
  left: p.x * box.width,
  top: p.y * box.height,
  width: p.w * box.width,
  height: p.w * box.width * aspect,
});

/** The placement for a rectangle on screen, kept inside the contract's ranges. */
export const pixelsToPlacement = (
  rect: { readonly left: number; readonly top: number; readonly width: number },
  box: Box,
): Placement =>
  clampPlacement({ x: rect.left / box.width, y: rect.top / box.height, w: rect.width / box.width });

/** Drag a camera by `dx`, `dy` pixels from where it was when the drag began. */
export const moveCam = (start: Placement, dx: number, dy: number, box: Box, aspect: number): Placement => {
  if (box.width <= 0 || box.height <= 0) return start;
  const h = heightFraction(start.w, aspect, box);
  return clampPlacement({
    x: clamp(start.x + dx / box.width, [-start.w + KEEP_ON_SCREEN, 1 - KEEP_ON_SCREEN]),
    y: clamp(start.y + dy / box.height, [-h + KEEP_ON_SCREEN, 1 - KEEP_ON_SCREEN]),
    w: start.w,
  });
};

/** Drag a camera's corner `dx` pixels to the right from where it was when the drag began. */
export const resizeCam = (start: Placement, dx: number, box: Box): Placement => {
  if (box.width <= 0) return start;
  return clampPlacement({ ...start, w: clamp(start.w + dx / box.width, [MIN_DRAG_WIDTH, 1]) });
};

/**
 * Where a camera starts before anyone has moved it: a column down the left
 * edge, then one down the right, so several cameras do not hide each other.
 */
export const defaultPlacement = (index: number): Placement => {
  const perColumn = 4;
  const w = 0.2;
  const column = Math.floor(index / perColumn) % 2;
  return { x: column === 0 ? 0.02 : 1 - w - 0.02, y: 0.02 + (index % perColumn) * 0.24, w };
};

/** What the viewer remembers about a session's cameras between visits. */
export interface SavedLayout {
  /** Placement by track id. */
  readonly pos: Readonly<Record<string, Placement>>;
  /** Shown (and so in the clip) by track id. */
  readonly on: Readonly<Record<string, boolean>>;
  /** Track ids in drawing order; the last is on top. */
  readonly order: ReadonlyArray<string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** Read a saved layout, dropping anything that is not the right shape (old versions, hand edits). */
export const parseSavedLayout = (text: string | null): SavedLayout => {
  const empty: SavedLayout = { pos: {}, on: {}, order: [] };
  if (!text) return empty;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return empty;
  }
  if (!isRecord(raw)) return empty;
  const pos: Record<string, Placement> = {};
  if (isRecord(raw.pos)) {
    for (const [id, p] of Object.entries(raw.pos)) {
      if (isRecord(p) && [p.x, p.y, p.w].every((n) => typeof n === "number" && Number.isFinite(n))) {
        pos[id] = clampPlacement(p as unknown as Placement);
      }
    }
  }
  const on: Record<string, boolean> = {};
  if (isRecord(raw.on)) {
    for (const [id, value] of Object.entries(raw.on)) if (typeof value === "boolean") on[id] = value;
  }
  const order = Array.isArray(raw.order) ? raw.order.filter((id): id is string => typeof id === "string") : [];
  return { pos, on, order };
};

/** One camera on the page. The list of these is in drawing order: the last is on top. */
export interface CamState {
  readonly trackId: string;
  /** Shown over the game, and so part of the clip. */
  readonly on: boolean;
  readonly placement: Placement;
}

/**
 * The cameras as the page opens: remembered order, placement and on/off
 * where there is a memory, defaults otherwise. Only the first `MAX_CAMS`
 * start switched on, so the default never asks for more than a clip can hold.
 */
export const initialCams = (trackIds: ReadonlyArray<string>, saved: SavedLayout): CamState[] => {
  const rank = (id: string) => {
    const at = saved.order.indexOf(id);
    return at === -1 ? saved.order.length + trackIds.indexOf(id) : at;
  };
  return trackIds
    .map((trackId, index) => ({
      trackId,
      on: saved.on[trackId] ?? index < MAX_CAMS,
      placement: saved.pos[trackId] ?? defaultPlacement(index),
    }))
    .sort((a, b) => rank(a.trackId) - rank(b.trackId));
};

export const toSavedLayout = (cams: ReadonlyArray<CamState>): SavedLayout => ({
  pos: Object.fromEntries(cams.map((cam) => [cam.trackId, cam.placement])),
  on: Object.fromEntries(cams.map((cam) => [cam.trackId, cam.on])),
  order: cams.map((cam) => cam.trackId),
});

const layoutKey = (sessionId: string) => `smashclips.layout.${sessionId}`;

export const loadLayout = (sessionId: string): SavedLayout => {
  try {
    return parseSavedLayout(localStorage.getItem(layoutKey(sessionId)));
  } catch {
    return parseSavedLayout(null);
  }
};

export const saveLayout = (sessionId: string, layout: SavedLayout): void => {
  try {
    localStorage.setItem(layoutKey(sessionId), JSON.stringify(layout));
  } catch {
    // Private browsing and the like: the layout just is not remembered.
  }
};

export const forgetLayout = (sessionId: string): void => {
  try {
    localStorage.removeItem(layoutKey(sessionId));
  } catch {
    // Nothing was remembered.
  }
};
