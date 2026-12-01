import type { TrackView } from "@smash-clips/core";
import { type CSSProperties, type KeyboardEvent, type PointerEvent, useEffect, useRef } from "react";
import type { SessionClock } from "./clock.ts";
import { type CamState, clampPlacement, moveCam, type Placement, resizeCam } from "./placement.ts";
import type { CreatePlayer } from "./player.ts";

/** A track's height divided by its width; 16:9 when the size is unknown. */
const aspectOf = (track: TrackView): number => (track.height ?? 9) / (track.width ?? 16);

interface VideoProps {
  track: TrackView;
  clock: SessionClock;
  createPlayer: CreatePlayer;
  /** The video could not load or stopped loading (its link expired, or the network failed). */
  onError: () => void;
}

function GameVideo(props: VideoProps) {
  const { track, clock, createPlayer } = props;
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    return clock.attachMain(createPlayer(ref.current), track.offset);
  }, [clock, createPlayer, track.offset]);
  return (
    <video
      ref={ref}
      className="viewer-game"
      data-track-id={track.trackId}
      src={track.previewUrl}
      controls
      playsInline
      preload="metadata"
      aria-label={`Game video: ${track.label}`}
      onError={props.onError}
    />
  );
}

function CamVideo(props: VideoProps) {
  const { track, clock, createPlayer } = props;
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    return clock.attachCamera(track.trackId, createPlayer(ref.current), track.offset);
  }, [clock, createPlayer, track.trackId, track.offset]);
  // Camera previews are silent; `muted` also lets browsers start them without a click.
  return (
    <video
      ref={ref}
      data-track-id={track.trackId}
      src={track.previewUrl}
      muted
      playsInline
      preload="auto"
      tabIndex={-1}
      onError={props.onError}
    />
  );
}

interface Drag {
  readonly mode: "move" | "resize";
  readonly x: number;
  readonly y: number;
  readonly box: DOMRect;
  readonly start: Placement;
}

function CamBox(props: {
  track: TrackView;
  placement: Placement;
  zIndex: number;
  clock: SessionClock;
  createPlayer: CreatePlayer;
  /** Changes when the videos' links were replaced, so the video loads anew. */
  epoch: number;
  onVideoError: () => void;
  frame: () => HTMLElement | null;
  onGrab: () => void;
  onPlace: (placement: Placement) => void;
}) {
  const { track, placement, zIndex, onPlace } = props;
  const drag = useRef<Drag | null>(null);
  const aspect = aspectOf(track);

  const down = (event: PointerEvent<HTMLDivElement>) => {
    const frame = props.frame();
    if (!frame) return;
    const resize = (event.target as Element).closest("[data-resize]") !== null;
    drag.current = {
      mode: resize ? "resize" : "move",
      x: event.clientX,
      y: event.clientY,
      box: frame.getBoundingClientRect(),
      start: placement,
    };
    props.onGrab();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Dragging still works without capture, just not past the frame's edge.
    }
    event.currentTarget.classList.add("dragging");
    event.preventDefault();
    event.stopPropagation();
  };

  const end = (event: PointerEvent<HTMLDivElement>) => {
    drag.current = null;
    event.currentTarget.classList.remove("dragging");
  };

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    // No button is down any more, yet no "up" arrived: the pointer was let go
    // somewhere this element did not hear of (capture was lost, or it was
    // released outside the window). Without this the camera would stick to
    // the pointer until the next click.
    if (event.buttons === 0) {
      end(event);
      return;
    }
    const dx = event.clientX - d.x;
    const dy = event.clientY - d.y;
    onPlace(d.mode === "move" ? moveCam(d.start, dx, dy, d.box, aspect) : resizeCam(d.start, dx, d.box));
  };

  // The same moves without a pointer: arrows shift by 1% of the frame, + and - resize.
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = 0.01;
    const moves: Record<string, Placement> = {
      ArrowLeft: { ...placement, x: placement.x - step },
      ArrowRight: { ...placement, x: placement.x + step },
      ArrowUp: { ...placement, y: placement.y - step },
      ArrowDown: { ...placement, y: placement.y + step },
      "+": { ...placement, w: placement.w + step },
      "=": { ...placement, w: placement.w + step },
      "-": { ...placement, w: placement.w - step },
    };
    const next = moves[event.key];
    if (!next) return;
    onPlace(clampPlacement(next));
    event.preventDefault();
    // Otherwise the arrow keys would also step the video.
    event.stopPropagation();
  };

  return (
    <div
      className="viewer-cam"
      role="group"
      tabIndex={0}
      aria-label={`${track.label} ${track.kind === "game" ? "game picture" : "camera"}. Drag to move, drag the corner to resize, or use the arrow, plus and minus keys.`}
      title={`${track.label}: drag to move`}
      // `data-cam` is from when every box was a camera; `data-kind` tells a game feed's box from a camera's.
      data-cam={track.trackId}
      data-kind={track.kind}
      style={{
        left: `${placement.x * 100}%`,
        top: `${placement.y * 100}%`,
        width: `${placement.w * 100}%`,
        aspectRatio: `${track.width ?? 16} / ${track.height ?? 9}`,
        zIndex,
      }}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={key}
    >
      <CamVideo
        key={props.epoch}
        track={track}
        clock={props.clock}
        createPlayer={props.createPlayer}
        onError={props.onVideoError}
      />
      <span className="viewer-cam-label">{track.label}</span>
      <div className="viewer-cam-resize" data-resize title="Drag to resize" />
    </div>
  );
}

/**
 * The picture: the game video with the boxes laid over it. A box is a camera
 * or another game feed; both are silent videos that follow the clock. The
 * frame has the game video's exact shape, so a box's position in the frame
 * is its position in the clip. With no game video (a session without one, or
 * a layout with no main picture, like side by side) it is a plain 16:9 frame
 * with only the boxes on it.
 */
export function Stage(props: {
  game: TrackView | undefined;
  /** False shows black where the game is, like a clip without the game video. */
  showGame: boolean;
  /** The tracks that can be boxes, by id, in a fixed order (the order their boxes have in the page). */
  tracks: ReadonlyMap<string, TrackView>;
  /** In drawing order; the last is on top. */
  cams: ReadonlyArray<CamState>;
  clock: SessionClock;
  createPlayer: CreatePlayer;
  /** Changes when the videos' links were replaced, so every video loads anew. */
  epoch: number;
  onVideoError: () => void;
  onGrab: (trackId: string) => void;
  onPlace: (trackId: string, placement: Placement) => void;
}) {
  const { game, cams, clock, createPlayer } = props;
  const frame = useRef<HTMLDivElement>(null);
  const width = game?.width ?? 16;
  const height = game?.height ?? 9;
  return (
    <div className="viewer-stage">
      <div
        ref={frame}
        className={props.showGame && game ? "viewer-frame" : "viewer-frame no-game"}
        data-testid="frame"
        style={{ "--ratio": `${width} / ${height}`, "--r": width / height } as CSSProperties}
      >
        {/* Keyed by track, so choosing another game view swaps the video and the clock carries the time over. */}
        {game && (
          <GameVideo
            key={`${game.trackId}:${props.epoch}`}
            track={game}
            clock={clock}
            createPlayer={createPlayer}
            onError={props.onVideoError}
          />
        )}
        {/*
          The boxes stay in the tracks' order in the page whatever is on top;
          which is on top is only a stacking number. Grabbing a camera brings
          it to the front, and if that moved its element in the page the
          browser would drop the pointer capture and the drag with it.
        */}
        {[...props.tracks.values()].map((track) => {
          const index = cams.findIndex((cam) => cam.trackId === track.trackId);
          const cam = cams[index];
          if (!cam?.on) return null;
          return (
            <CamBox
              key={cam.trackId}
              track={track}
              placement={cam.placement}
              zIndex={2 + index}
              clock={clock}
              createPlayer={createPlayer}
              epoch={props.epoch}
              onVideoError={props.onVideoError}
              frame={() => frame.current}
              onGrab={() => props.onGrab(cam.trackId)}
              onPlace={(placement) => props.onPlace(cam.trackId, placement)}
            />
          );
        })}
      </div>
    </div>
  );
}
