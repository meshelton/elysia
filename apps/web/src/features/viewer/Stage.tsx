import type { TrackView } from "@smash-clips/core";
import { type CSSProperties, type KeyboardEvent, type PointerEvent, useEffect, useRef } from "react";
import type { SessionClock } from "./clock.ts";
import { type CamState, clampPlacement, moveCam, type Placement, resizeCam } from "./placement.ts";
import type { CreatePlayer } from "./player.ts";

/** A track's height divided by its width; 16:9 when the size is unknown. */
const aspectOf = (track: TrackView): number => (track.height ?? 9) / (track.width ?? 16);

function GameVideo(props: { track: TrackView; clock: SessionClock; createPlayer: CreatePlayer }) {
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
    />
  );
}

function CamVideo(props: { track: TrackView; clock: SessionClock; createPlayer: CreatePlayer }) {
  const { track, clock, createPlayer } = props;
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    return clock.attachCamera(track.trackId, createPlayer(ref.current), track.offset);
  }, [clock, createPlayer, track.trackId, track.offset]);
  // Camera previews are silent; `muted` also lets browsers start them without a click.
  return <video ref={ref} data-track-id={track.trackId} src={track.previewUrl} muted playsInline preload="auto" tabIndex={-1} />;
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

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = event.clientX - d.x;
    const dy = event.clientY - d.y;
    onPlace(d.mode === "move" ? moveCam(d.start, dx, dy, d.box, aspect) : resizeCam(d.start, dx, d.box));
  };

  const end = (event: PointerEvent<HTMLDivElement>) => {
    drag.current = null;
    event.currentTarget.classList.remove("dragging");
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
      aria-label={`${track.label} camera. Drag to move, drag the corner to resize, or use the arrow, plus and minus keys.`}
      title={`${track.label}: drag to move`}
      data-cam={track.trackId}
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
      <CamVideo track={track} clock={props.clock} createPlayer={props.createPlayer} />
      <span className="viewer-cam-label">{track.label}</span>
      <div className="viewer-cam-resize" data-resize title="Drag to resize" />
    </div>
  );
}

/**
 * The picture: the game video with the cameras laid over it. The frame has
 * the game video's exact shape, so a camera's position in the frame is its
 * position in the clip.
 */
export function Stage(props: {
  game: TrackView;
  /** False shows black where the game is, like a clip without the game video. */
  showGame: boolean;
  /** Camera tracks by id. */
  tracks: ReadonlyMap<string, TrackView>;
  /** In drawing order; the last is on top. */
  cams: ReadonlyArray<CamState>;
  clock: SessionClock;
  createPlayer: CreatePlayer;
  onGrab: (trackId: string) => void;
  onPlace: (trackId: string, placement: Placement) => void;
}) {
  const { game, cams, clock, createPlayer } = props;
  const frame = useRef<HTMLDivElement>(null);
  const width = game.width ?? 16;
  const height = game.height ?? 9;
  return (
    <div className="viewer-stage">
      <div
        ref={frame}
        className={props.showGame ? "viewer-frame" : "viewer-frame no-game"}
        data-testid="frame"
        style={{ "--ratio": `${width} / ${height}`, "--r": width / height } as CSSProperties}
      >
        {/* Keyed by track, so choosing another game view swaps the video and the clock carries the time over. */}
        <GameVideo key={game.trackId} track={game} clock={clock} createPlayer={createPlayer} />
        {cams.map((cam, index) => {
          const track = props.tracks.get(cam.trackId);
          if (!cam.on || !track) return null;
          return (
            <CamBox
              key={cam.trackId}
              track={track}
              placement={cam.placement}
              zIndex={2 + index}
              clock={clock}
              createPlayer={createPlayer}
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
