/**
 * Ready-made layouts on the stage: turning a clip layout (a preset from the
 * core, or a suggested clip's) into what the stage shows, and working out
 * which videos the stage plays for the state it is in.
 */
import type { ClipLayout, LayoutTrack, TrackView } from "@smash-clips/core";
import type { CamState } from "./placement.ts";

/**
 * The session's tracks as the core's layout functions want them. The core
 * takes a track with a width and a height to have a picture; the viewer can
 * only show one that also has a preview. So a track without a preview is
 * passed on as sound only, and a preview of unknown size as 16:9 (the shape
 * the stage draws it in).
 */
export const layoutTracks = (tracks: ReadonlyArray<TrackView>): LayoutTrack[] =>
  tracks.map((track) => {
    const base = { trackId: track.trackId, kind: track.kind, hasAudio: track.hasAudio };
    if (track.previewUrl === undefined) return base;
    const sized = track.width !== undefined && track.height !== undefined;
    return { ...base, width: sized ? track.width : 16, height: sized ? track.height : 9 };
  });

/** What the stage is set to. */
export interface StageState {
  /** The game feed chosen as the main one, when the session has a game picture. */
  readonly gameId: string | undefined;
  /** Whether the clip has a main picture. Side by side has none. */
  readonly includeGame: boolean;
  /** Every track that can be a box, in drawing order; the last is on top. */
  readonly boxes: ReadonlyArray<CamState>;
}

/**
 * Set the stage to a layout. The layout's boxes are switched on where it puts
 * them, in its drawing order; every other box is switched off but keeps its
 * place, so ticking it again brings it back where it was. A layout with no
 * main picture leaves the chosen game feed chosen (it is only not shown).
 */
export const applyLayout = (layout: ClipLayout, stage: StageState): StageState => {
  const placed = new Set<string>(layout.cams.map((cam) => cam.trackId));
  const known = new Set(stage.boxes.map((box) => box.trackId));
  return {
    gameId: layout.gameTrackId ?? stage.gameId,
    includeGame: layout.gameTrackId !== undefined,
    boxes: [
      ...stage.boxes.filter((box) => !placed.has(box.trackId)).map((box) => ({ ...box, on: false })),
      ...layout.cams
        .filter((cam) => known.has(cam.trackId))
        .map((cam) => ({ trackId: cam.trackId as string, on: true, placement: { x: cam.x, y: cam.y, w: cam.w } })),
    ],
  };
};

/** The sound tracks a layout leaves out, for the sound checkboxes. */
export const audioOffFor = (layout: ClipLayout, audioTrackIds: ReadonlyArray<string>): ReadonlySet<string> => {
  const on = new Set<string>(layout.audioTrackIds);
  return new Set(audioTrackIds.filter((trackId) => !on.has(trackId)));
};

export interface StagePicture {
  /** The clip's main picture, if it has one. */
  readonly gameTrackId: string | undefined;
  /**
   * The game feed whose video the page plays as the leader: it drives the
   * clock and is the preview's sound. Undefined when there is none to play.
   */
  readonly leaderId: string | undefined;
  /** The boxes as drawn and as sent. */
  readonly boxes: ReadonlyArray<CamState>;
}

/**
 * What the stage draws for its state.
 *
 * A feed is never on the page twice. While the chosen feed is the main
 * picture, its own box is not drawn (it would be the same picture again, and
 * the clip would carry it twice). When the main picture is off and the chosen
 * feed is drawn as a box instead (side by side), there is no leader video:
 * the stage is a plain frame and the clock keeps time itself. With the main
 * picture off and no box of that feed, its video stays as a hidden leader, so
 * the preview keeps its sound, as it always did with "Game video" unticked.
 */
export const stagePicture = (stage: StageState): StagePicture => {
  const { gameId, includeGame, boxes } = stage;
  if (gameId === undefined) return { gameTrackId: undefined, leaderId: undefined, boxes };
  if (includeGame) {
    return {
      gameTrackId: gameId,
      leaderId: gameId,
      boxes: boxes.map((box) => (box.trackId === gameId && box.on ? { ...box, on: false } : box)),
    };
  }
  const asBox = boxes.some((box) => box.trackId === gameId && box.on);
  return { gameTrackId: undefined, leaderId: asBox ? undefined : gameId, boxes };
};
