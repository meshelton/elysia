import type { Marker, Match } from "@smash-clips/core";
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { dragInPoint, dragOutPoint } from "./clip.ts";
import type { SessionClock } from "./clock.ts";
import { matchSpan } from "./matches.ts";
import { formatTime, percentOf } from "./time.ts";
import { useClock } from "./useClock.ts";

type DragMode = "seek" | "in" | "out" | "pair";

/**
 * The bar under the video: the matches as spans, the In to Out range, the
 * playhead and the markers. Click or drag to seek; drag the IN and OUT handles to adjust them
 * (the video follows, so you see the exact frame).
 */
export function Timeline(props: {
  clock: SessionClock;
  /** The session's length, used until the video knows its own. */
  fallbackDuration: number | undefined;
  inPoint: number | null;
  outPoint: number | null;
  markers: ReadonlyArray<Marker>;
  matches: ReadonlyArray<Match>;
  onRange: (range: { inPoint: number | null; outPoint: number | null }) => void;
}) {
  const { clock, inPoint, outPoint } = props;
  useClock(clock);
  const total = clock.duration() ?? props.fallbackDuration ?? 0;
  const now = clock.time();
  const paused = clock.paused();

  const track = useRef<HTMLDivElement>(null);
  const playhead = useRef<HTMLDivElement>(null);
  const drag = useRef<{ mode: DragMode; startX: number; wasPlaying: boolean } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [hover, setHover] = useState<{ left: number; time: number } | null>(null);

  // Videos report their time only a few times a second. While playing, move
  // the playhead every frame so it glides; done on the element directly so
  // React does not re-render sixty times a second.
  useEffect(() => {
    if (paused || total <= 0) return;
    let frame = requestAnimationFrame(function tick() {
      if (playhead.current) playhead.current.style.left = `${percentOf(clock.time(), total)}%`;
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [clock, paused, total]);

  const timeAt = (clientX: number): number => {
    const rect = track.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) * total;
  };

  const dragTo = (mode: DragMode, clientX: number) => {
    let time = timeAt(clientX);
    if (mode === "in") {
      time = dragInPoint(time, outPoint);
      props.onRange({ inPoint: time, outPoint });
    } else if (mode === "out") {
      time = dragOutPoint(time, inPoint, total);
      props.onRange({ inPoint, outPoint: time });
    }
    clock.seek(time);
  };

  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (total <= 0) return;
    const handle = (event.target as Element).closest("[data-handle]")?.getAttribute("data-handle");
    let mode: DragMode = handle === "in" ? "in" : handle === "out" ? "out" : "seek";
    const width = track.current?.getBoundingClientRect().width ?? 0;
    if (handle && inPoint !== null && outPoint !== null) {
      const apart = (Math.abs(percentOf(outPoint, total) - percentOf(inPoint, total)) * width) / 100;
      // In and Out sit on top of each other: the first movement decides
      // which one is being dragged (left is In, right is Out).
      if (apart < 16) mode = "pair";
    }
    // Paused while the pointer is down, so the video shows the exact frame
    // under it; playing carries on from there when the pointer is let go.
    drag.current = { mode, startX: event.clientX, wasPlaying: !clock.paused() };
    clock.pause();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Dragging still works without capture.
    }
    setDragging(true);
    if (mode !== "pair") dragTo(mode, event.clientX);
    event.preventDefault();
  };

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d?.mode === "pair" && Math.abs(event.clientX - d.startX) > 2) {
      d.mode = event.clientX < d.startX ? "in" : "out";
    }
    if (d && d.mode !== "pair") dragTo(d.mode, event.clientX);
    if (total <= 0 || (event.pointerType === "touch" && !d)) return;
    const rect = track.current?.getBoundingClientRect();
    if (!rect) return;
    setHover({ left: Math.min(rect.width - 30, Math.max(30, event.clientX - rect.left)), time: timeAt(event.clientX) });
  };

  const end = () => {
    const d = drag.current;
    drag.current = null;
    setDragging(false);
    if (d?.wasPlaying) clock.play();
  };

  return (
    <div
      className={dragging ? "viewer-timeline dragging" : "viewer-timeline"}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onPointerLeave={() => {
        if (!drag.current) setHover(null);
      }}
    >
      <div
        ref={track}
        className="viewer-tl-track"
        data-testid="timeline"
        role="slider"
        tabIndex={0}
        aria-label="Session timeline. Left and right arrows step one second."
        aria-valuemin={0}
        aria-valuemax={Math.round(total)}
        aria-valuenow={Math.round(now)}
        aria-valuetext={`${formatTime(now, false)} of ${formatTime(total, false)}`}
      >
        {inPoint !== null && outPoint !== null && (
          <div
            className="viewer-tl-range"
            style={{
              left: `${percentOf(inPoint, total)}%`,
              width: `${percentOf(outPoint, total) - percentOf(inPoint, total)}%`,
            }}
          />
        )}
        {props.matches.map((match, index) => {
          const span = matchSpan(match, total);
          return (
            <div
              key={match.id}
              className="viewer-tl-match"
              data-testid="timeline-match"
              title={`Match ${index + 1}${match.mode ? ` (${match.mode})` : ""}`}
              style={{ left: `${span.left}%`, width: `${span.width}%` }}
            />
          );
        })}
        {props.markers.map((marker) => (
          <div
            key={marker.markerId}
            className="viewer-tl-marker"
            title={`${marker.label} (${formatTime(marker.at, false)})`}
            style={{ left: `${percentOf(marker.at, total)}%` }}
          />
        ))}
        <div ref={playhead} className="viewer-tl-playhead" style={{ left: `${percentOf(now, total)}%` }} />
        {inPoint !== null && (
          <div
            className="viewer-tl-handle viewer-tl-in"
            data-handle="in"
            title="In: drag to adjust"
            style={{ left: `${percentOf(inPoint, total)}%` }}
          >
            <span>IN</span>
          </div>
        )}
        {outPoint !== null && (
          <div
            className="viewer-tl-handle viewer-tl-out"
            data-handle="out"
            title="Out: drag to adjust"
            style={{ left: `${percentOf(outPoint, total)}%` }}
          >
            <span>OUT</span>
          </div>
        )}
      </div>
      {hover && (
        <div className="viewer-tl-hover" style={{ left: `${hover.left}px` }}>
          {formatTime(hover.time)}
        </div>
      )}
    </div>
  );
}

/** The current time and the session's length, as text. */
export function TimeReadout(props: { clock: SessionClock; fallbackDuration: number | undefined }) {
  useClock(props.clock);
  const total = props.clock.duration() ?? props.fallbackDuration;
  return (
    <span className="viewer-time" data-testid="now">
      {formatTime(props.clock.time())} / {formatTime(total, false)}
    </span>
  );
}
