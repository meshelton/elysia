/**
 * Suggested clips and ready-made layouts, for any game (DESIGN.md clip modes
 * 2 and 4). Plain functions of a session's tracks and markers, so the site
 * can offer them without a round trip and a game module can add its own.
 */
import type { ClipLayout } from "./events/clip.ts";
import type { Id } from "./ids.ts";

/** What these functions need to know about a track. `TrackView` and `AssembledTrack` both fit. */
export interface LayoutTrack {
  readonly trackId: Id;
  readonly kind: "game" | "camera" | "mic";
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly hasAudio: boolean;
}

/** How long before and after the moment a suggested clip runs (DESIGN.md: about 8 s before, 3 s after). */
export const HIGHLIGHT_BEFORE_SECONDS = 8;
export const HIGHLIGHT_AFTER_SECONDS = 3;

/** The most pictures a clip can hold besides its main one. Matches `ClipLayout`. */
export const MAX_BOXES = 8;

/** In and out points around a moment, kept inside the session. */
export const highlightWindow = (
  at: number,
  duration: number,
  around: { readonly before?: number; readonly after?: number } = {},
): { readonly start: number; readonly end: number } => {
  const start = Math.max(0, at - (around.before ?? HIGHLIGHT_BEFORE_SECONDS));
  const end = Math.min(duration, at + (around.after ?? HIGHLIGHT_AFTER_SECONDS));
  // A marker in the session's last instant still gets a clip with some length.
  return end - start >= 1 ? { start, end } : { start: Math.max(0, Math.min(start, duration - 1)), end: duration };
};

const hasPicture = (track: LayoutTrack): boolean => track.width !== undefined && track.height !== undefined;

/** Game feeds that can be shown (a game feed's separate sound track cannot). */
export const gameViews = (tracks: ReadonlyArray<LayoutTrack>): ReadonlyArray<LayoutTrack> =>
  tracks.filter((track) => track.kind === "game" && hasPicture(track));

const cameras = (tracks: ReadonlyArray<LayoutTrack>): ReadonlyArray<LayoutTrack> =>
  tracks.filter((track) => track.kind === "camera" && hasPicture(track));

const audible = (tracks: ReadonlyArray<LayoutTrack>): Array<Id> =>
  tracks.filter((track) => track.hasAudio).map((track) => track.trackId);

/** A box's height as a fraction of a 16:9 frame, given its width as a fraction. */
const heightOf = (track: LayoutTrack, w: number): number =>
  track.width && track.height ? (w * (track.height / track.width) * 16) / 9 : w;

/** Cameras in a row along the bottom edge, left to right. */
const cameraRow = (cams: ReadonlyArray<LayoutTrack>, room: number): ClipLayout["cams"] => {
  const shown = cams.slice(0, Math.max(0, room));
  const gap = 0.015;
  // Shrink the row to fit when there are many cameras.
  const w = Math.min(0.18, (1 - gap * (shown.length + 1)) / Math.max(1, shown.length));
  return shown.map((cam, index) => ({
    trackId: cam.trackId,
    x: gap + index * (w + gap),
    y: Math.max(0, 1 - heightOf(cam, w) - gap * (16 / 9)),
    w,
  }));
};

export interface LayoutPreset {
  readonly id: "game-and-cameras" | "cameras-only" | "side-by-side" | "picture-in-picture";
  readonly name: string;
  readonly layout: ClipLayout;
}

/**
 * The ready-made layouts this session's tracks allow:
 *
 * - **Game and cameras:** one game picture, cameras in a row along the bottom.
 * - **Cameras only:** when no game picture was recorded.
 * - **Side by side:** two to four game feeds in a row or a grid, for games
 *   where each player has a point of view.
 * - **Picture in picture:** one game feed full size, the others small in a
 *   corner.
 *
 * `mainTrackId` picks which game feed is the full-size one; the first is the default.
 */
export const layoutPresets = (tracks: ReadonlyArray<LayoutTrack>, mainTrackId?: Id): ReadonlyArray<LayoutPreset> => {
  const games = gameViews(tracks);
  const main = games.find((track) => track.trackId === mainTrackId) ?? games[0];
  const cams = cameras(tracks);
  const audioTrackIds = audible(tracks);
  if (main === undefined) {
    if (cams.length === 0) return [];
    const w = cams.length === 1 ? 1 : 0.5;
    return [
      {
        id: "cameras-only",
        name: "Cameras only",
        layout: {
          cams: cams.slice(0, 4).map((cam, index) => ({
            trackId: cam.trackId,
            x: cams.length === 1 ? 0 : (index % 2) * 0.5,
            y: cams.length <= 2 ? (1 - heightOf(cam, w)) / 2 : Math.floor(index / 2) * 0.5,
            w,
          })),
          audioTrackIds,
        },
      },
    ];
  }

  const presets: Array<LayoutPreset> = [
    {
      id: "game-and-cameras",
      name: "Game and cameras",
      layout: { gameTrackId: main.trackId, cams: cameraRow(cams, MAX_BOXES), audioTrackIds },
    },
  ];
  if (games.length < 2) return presets;

  const others = games.filter((track) => track !== main);
  const side = [main, ...others].slice(0, 4);
  const grid = side.length > 2;
  const sideBoxes = side.map((track, index) => ({
    trackId: track.trackId,
    x: (index % 2) * 0.5,
    // Two feeds sit in the middle of the frame; three or four fill a grid.
    y: grid ? Math.floor(index / 2) * 0.5 : Math.max(0, (1 - heightOf(track, 0.5)) / 2),
    w: 0.5,
  }));
  presets.push({
    id: "side-by-side",
    name: "Side by side",
    layout: { cams: [...sideBoxes, ...cameraRow(cams, MAX_BOXES - sideBoxes.length)], audioTrackIds },
  });

  const small = 0.28;
  const corner = others.slice(0, 3).map((track, index) => ({
    trackId: track.trackId,
    x: 1 - small - 0.015,
    y: 0.02 + index * (heightOf(track, small) + 0.02),
    w: small,
  }));
  presets.push({
    id: "picture-in-picture",
    name: "Picture in picture",
    layout: {
      gameTrackId: main.trackId,
      cams: [...corner, ...cameraRow(cams, MAX_BOXES - corner.length)],
      audioTrackIds,
    },
  });
  return presets;
};

export interface HighlightSuggestion {
  /** Stable for the same moment, so the site can remember which were made into clips. */
  readonly id: string;
  /** The moment, in seconds on the session's timeline. */
  readonly at: number;
  readonly label: string;
  readonly source: "marker" | "module";
  readonly start: number;
  readonly end: number;
  readonly layout: ClipLayout;
}

/**
 * One suggested clip per marker and per module highlight, in time order.
 *
 * A module highlight that names tracks (say, the two players in a fight)
 * keeps only those cameras and game feeds; a marker shows everything.
 */
export const highlightSuggestions = (session: {
  readonly duration: number;
  readonly tracks: ReadonlyArray<LayoutTrack>;
  readonly markers: ReadonlyArray<{ readonly markerId: string; readonly at: number; readonly label: string }>;
  /** From `GameModule.highlights`, when the session has a module. */
  readonly moduleHighlights?: ReadonlyArray<{ readonly at: number; readonly label: string; readonly trackIds: ReadonlyArray<Id> }>;
  /** Which layout to suggest. Defaults to the first the tracks allow. */
  readonly presetId?: LayoutPreset["id"];
}): ReadonlyArray<HighlightSuggestion> => {
  const layoutFor = (tracks: ReadonlyArray<LayoutTrack>): ClipLayout | undefined => {
    const presets = layoutPresets(tracks);
    return (presets.find((preset) => preset.id === session.presetId) ?? presets[0])?.layout;
  };
  const all = layoutFor(session.tracks);
  if (all === undefined || session.duration <= 0) return [];

  const fromMarkers = session.markers
    .filter((marker) => marker.at >= 0 && marker.at <= session.duration)
    .map((marker): HighlightSuggestion => ({
      id: `marker:${marker.markerId}`,
      at: marker.at,
      label: marker.label,
      source: "marker",
      ...highlightWindow(marker.at, session.duration),
      layout: all,
    }));

  const fromModule = (session.moduleHighlights ?? [])
    .filter((highlight) => highlight.at >= 0 && highlight.at <= session.duration)
    .map((highlight, index): HighlightSuggestion => {
      const named = new Set<string>(highlight.trackIds);
      // Sound stays whole: the people not on screen are still part of the moment.
      const chosen = session.tracks.filter(
        (track) => named.size === 0 || named.has(track.trackId) || !hasPicture(track) || track === gameViews(session.tracks)[0],
      );
      return {
        id: `module:${index}:${highlight.at}`,
        at: highlight.at,
        label: highlight.label,
        source: "module",
        ...highlightWindow(highlight.at, session.duration),
        layout: layoutFor(chosen) ?? all,
      };
    });

  return [...fromMarkers, ...fromModule].sort((a, b) => a.at - b.at);
};
