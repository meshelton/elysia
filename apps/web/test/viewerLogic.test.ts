import { type ClipLayout, type ClipSummary, type Id, layoutPresets } from "@smash-clips/core";
import { describe, expect, it, vi } from "vitest";
import {
  buildLayout,
  buildRequest,
  clipTitle,
  describeStatus,
  dragInPoint,
  dragOutPoint,
  MAX_CLIP_SECONDS,
  pollClip,
  shareUrl,
  validateClip,
} from "../src/features/viewer/clip.ts";
import { SessionClock } from "../src/features/viewer/clock.ts";
import { errorMessage, isNotFound } from "../src/features/viewer/errors.ts";
import { FakePlayer } from "../src/features/viewer/fakePlayer.ts";
import { keyAction } from "../src/features/viewer/keyboard.ts";
import {
  applyLayout,
  audioOffFor,
  layoutTracks,
  type StageState,
  stagePicture,
} from "../src/features/viewer/layouts.ts";
import { cutLines, matchLines, matchSpan } from "../src/features/viewer/matches.ts";
import {
  clampPlacement,
  defaultPlacement,
  heightFraction,
  initialCams,
  LIMITS,
  MAX_BOXES,
  moveCam,
  parseSavedLayout,
  pixelsToPlacement,
  placementToPixels,
  resizeCam,
  toSavedLayout,
} from "../src/features/viewer/placement.ts";
import { FRESH_LINK_MS, onMediaError } from "../src/features/viewer/recovery.ts";
import { clipForSuggestion, suggestionLine, suggestionTitle } from "../src/features/viewer/suggestions.ts";
import { decideSync, DRIFT_TOLERANCE, mediaTime, sessionTime } from "../src/features/viewer/sync.ts";
import { formatTime, percentOf } from "../src/features/viewer/time.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as Id;

describe("formatTime", () => {
  it("shows minutes, seconds and hundredths", () => {
    expect(formatTime(0)).toBe("0:00.00");
    expect(formatTime(75.5)).toBe("1:15.50");
    expect(formatTime(9.999)).toBe("0:10.00");
  });
  it("adds hours only past an hour", () => {
    expect(formatTime(3600 + 62.25)).toBe("1:01:02.25");
    expect(formatTime(3599, false)).toBe("59:59");
  });
  it("never shows sixty seconds", () => {
    expect(formatTime(59.999)).toBe("1:00.00");
    expect(formatTime(59.999, false)).toBe("0:59");
  });
  it("shows a dash for a time that is not set", () => {
    expect(formatTime(null)).toBe("--");
    expect(formatTime(undefined)).toBe("--");
    expect(formatTime(Number.NaN)).toBe("--");
  });
  it("places a time on the bar, inside it", () => {
    expect(percentOf(30, 120)).toBe(25);
    expect(percentOf(500, 120)).toBe(100);
    expect(percentOf(-1, 120)).toBe(0);
    expect(percentOf(5, 0)).toBe(0);
  });
});

describe("camera time", () => {
  it("is the session time minus the track's offset", () => {
    expect(mediaTime(10, 0)).toBe(10);
    expect(mediaTime(10, 0.5)).toBe(9.5);
    expect(mediaTime(10, -2)).toBe(12);
  });
  it("round-trips with sessionTime", () => {
    expect(sessionTime(mediaTime(42.25, 1.5), 1.5)).toBe(42.25);
  });
});

describe("decideSync", () => {
  const follower = { time: 10, duration: 100, paused: false };
  it("leaves a camera alone within the tolerance", () => {
    const d = decideSync({ target: 10 + DRIFT_TOLERANCE - 0.01, follower, leaderPaused: false, force: false });
    expect(d).toEqual({ visible: true, seekTo: undefined, set: undefined });
  });
  it("pulls a camera back once it drifts past the tolerance, either way", () => {
    expect(decideSync({ target: 10.5, follower, leaderPaused: false, force: false }).seekTo).toBe(10.5);
    expect(decideSync({ target: 9.5, follower, leaderPaused: false, force: false }).seekTo).toBe(9.5);
  });
  it("lands exactly when forced, however small the difference", () => {
    expect(decideSync({ target: 10.01, follower, leaderPaused: false, force: true }).seekTo).toBe(10.01);
  });
  it("matches the leader's play state", () => {
    expect(decideSync({ target: 10, follower, leaderPaused: true, force: false }).set).toBe("pause");
    expect(
      decideSync({ target: 10, follower: { ...follower, paused: true }, leaderPaused: false, force: false }).set,
    ).toBe("play");
  });
  it("hides and pauses a camera before its start and after its end, without seeking", () => {
    expect(decideSync({ target: -0.5, follower, leaderPaused: false, force: true })).toEqual({
      visible: false,
      seekTo: undefined,
      set: "pause",
    });
    expect(decideSync({ target: 100.5, follower, leaderPaused: false, force: true }).visible).toBe(false);
    expect(
      decideSync({ target: -1, follower: { ...follower, paused: true }, leaderPaused: false, force: false }).set,
    ).toBeUndefined();
  });
  it("shows a camera whose length is not known yet", () => {
    const d = decideSync({ target: 500, follower: { ...follower, duration: undefined }, leaderPaused: false, force: false });
    expect(d.visible).toBe(true);
  });
});

describe("SessionClock", () => {
  const setup = () => {
    const clock = new SessionClock();
    const game = new FakePlayer(600);
    const early = new FakePlayer(600);
    const late = new FakePlayer(600);
    clock.attachMain(game, 0);
    clock.attachCamera("early", early, -2);
    clock.attachCamera("late", late, 0.5);
    return { clock, game, early, late };
  };

  it("moves every camera to its own time on a seek", () => {
    const { clock, game, early, late } = setup();
    clock.seek(30);
    expect(game.currentTime).toBe(30);
    expect(early.currentTime).toBe(32);
    expect(late.currentTime).toBe(29.5);
    expect(clock.time()).toBe(30);
  });

  it("starts and stops the cameras with the game", () => {
    const { clock, early, late } = setup();
    clock.seek(10);
    clock.play();
    expect([early.isPaused, late.isPaused]).toEqual([false, false]);
    clock.pause();
    expect([early.isPaused, late.isPaused]).toEqual([true, true]);
  });

  it("corrects only cameras that drifted past the tolerance while playing", () => {
    const { clock, game, early, late } = setup();
    clock.seek(10);
    clock.play();
    early.seeks.length = 0;
    late.seeks.length = 0;
    // The game runs on 1 s; one camera kept up, the other fell 0.6 s behind.
    early.currentTime += 1;
    late.currentTime += 0.4;
    game.advance(1);
    expect(early.seeks).toEqual([]);
    expect(late.seeks).toEqual([10.5]);
  });

  it("hides a camera that has not started yet and shows it once it has", () => {
    const { clock, late } = setup();
    clock.seek(0.2);
    expect(late.visible).toBe(false);
    clock.seek(3);
    expect(late.visible).toBe(true);
    expect(late.currentTime).toBe(2.5);
  });

  it("passes the playback rate to every video, also when the game video's own controls change it", () => {
    const { clock, game, early, late } = setup();
    clock.setRate(2);
    expect([game.playbackRate, early.playbackRate, late.playbackRate]).toEqual([2, 2, 2]);
    game.setRate(0.5);
    expect([early.playbackRate, late.playbackRate]).toEqual([0.5, 0.5]);
    expect(clock.rate()).toBe(0.5);
  });

  it("uses the game track's own offset for the session time", () => {
    const clock = new SessionClock();
    const game = new FakePlayer(600);
    const cam = new FakePlayer(600);
    clock.attachMain(game, 1.5);
    clock.attachCamera("cam", cam, 0);
    clock.seek(20);
    expect(game.currentTime).toBe(18.5);
    expect(cam.currentTime).toBe(20);
    expect(clock.duration()).toBe(601.5);
  });

  it("keeps the place, the rate and playing when the game view is swapped", () => {
    const { clock, game } = setup();
    clock.setRate(1.5);
    clock.seek(40);
    clock.play();
    const other = new FakePlayer(600);
    clock.attachMain(other, 1);
    expect(other.currentTime).toBe(39);
    expect(other.isPaused).toBe(false);
    expect(other.playbackRate).toBe(1.5);
    // The old video no longer drives anything.
    game.seek(0);
    expect(clock.time()).toBe(40);
  });

  it("brings a camera attached later straight to the right time", () => {
    const { clock } = setup();
    clock.seek(50);
    const joined = new FakePlayer(600);
    clock.attachCamera("joined", joined, 3);
    expect(joined.currentTime).toBe(47);
  });

  it("stops following a detached camera", () => {
    const { clock } = setup();
    const cam = new FakePlayer(600);
    const detach = clock.attachCamera("cam", cam, 0);
    detach();
    clock.seek(90);
    expect(cam.currentTime).toBe(0);
  });

  it("steps while paused and never before zero", () => {
    const { clock, game } = setup();
    clock.seek(1);
    clock.play();
    clock.step(-5);
    expect(game.isPaused).toBe(true);
    expect(clock.time()).toBe(0);
  });

  it("plays from In and pauses at Out", () => {
    const { clock, game } = setup();
    clock.playRange(10, 12);
    expect(game.currentTime).toBe(10);
    expect(game.isPaused).toBe(false);
    game.advance(1);
    expect(game.isPaused).toBe(false);
    game.advance(1.1);
    expect(game.isPaused).toBe(true);
    // The stop is used up: playing on does not pause again.
    clock.play();
    game.advance(1);
    expect(game.isPaused).toBe(false);
  });

  it("forgets the Out stop when the user seeks, pauses or steps before reaching it", () => {
    for (const interrupt of [
      (clock: SessionClock) => clock.seek(10.5),
      (clock: SessionClock) => clock.pause(),
      (clock: SessionClock) => clock.step(0.5),
      // The video's own pause button.
      (_: SessionClock, game: FakePlayer) => game.pause(),
    ]) {
      const { clock, game } = setup();
      clock.playRange(10, 12);
      interrupt(clock, game);
      clock.play();
      game.advance(5);
      // Past the old Out point and still playing.
      expect(game.isPaused).toBe(false);
    }
  });

  it("never reports a time before the session's start, even for a game track that begins before it", () => {
    const clock = new SessionClock();
    const game = new FakePlayer(600);
    clock.attachMain(game, -2);
    expect(clock.time()).toBe(0);
    // The video's own controls can go to its very start, two seconds before the session's.
    game.seek(1);
    expect(clock.time()).toBe(0);
    game.seek(5);
    expect(clock.time()).toBe(3);
  });

  /** A timer the test moves by hand. */
  const manualTimer = () => {
    let time = 0;
    let tick: (() => void) | undefined;
    return {
      now: () => time,
      every: (fn: () => void) => {
        tick = fn;
        return () => {
          tick = undefined;
        };
      },
      pass(ms: number) {
        time += ms;
        tick?.();
      },
      running: () => tick !== undefined,
    };
  };

  it("keeps time itself for a session with no game video, and the cameras follow", () => {
    const timer = manualTimer();
    const clock = new SessionClock({ length: 60, now: timer.now, every: timer.every });
    const cam = new FakePlayer(600);
    const late = new FakePlayer(600);
    clock.attachCamera("cam", cam, 0);
    clock.attachCamera("late", late, 30);
    expect(clock.duration()).toBe(60);
    expect(clock.paused()).toBe(true);
    expect(late.visible).toBe(false);

    clock.seek(10);
    expect(clock.time()).toBe(10);
    expect(cam.currentTime).toBe(10);

    clock.play();
    expect(clock.paused()).toBe(false);
    expect(cam.isPaused).toBe(false);
    timer.pass(2000);
    expect(clock.time()).toBe(12);
    clock.setRate(2);
    timer.pass(1000);
    expect(clock.time()).toBe(14);
    clock.setRate(1);

    // A camera that joined late has a large offset: hidden until then, shown from then.
    clock.seek(40);
    expect(late.visible).toBe(true);
    expect(late.currentTime).toBe(10);

    clock.pause();
    expect(cam.isPaused).toBe(true);
    expect(timer.running()).toBe(false);
    timer.pass(5000);
    expect(clock.time()).toBe(40);

    // It stops at the session's end.
    clock.play();
    timer.pass(30_000);
    expect(clock.time()).toBe(60);
    expect(clock.paused()).toBe(true);
    expect(timer.running()).toBe(false);
  });

  it("plays In to Out on its own timer too, and forgets the stop on a pause", () => {
    const timer = manualTimer();
    const clock = new SessionClock({ length: 60, now: timer.now, every: timer.every });
    clock.playRange(10, 12);
    timer.pass(1000);
    expect(clock.paused()).toBe(false);
    timer.pass(1500);
    expect(clock.paused()).toBe(true);

    clock.playRange(10, 12);
    clock.pause();
    clock.play();
    timer.pass(5000);
    // Past the old Out point and still playing.
    expect(clock.paused()).toBe(false);
    expect(clock.time()).toBe(15);
    clock.pause();
  });

  it("starts before a game feed that joined late, and hands over to it when its picture begins", () => {
    const timer = manualTimer();
    const clock = new SessionClock({ length: 900, now: timer.now, every: timer.every });
    const game = new FakePlayer(300);
    const cam = new FakePlayer(900);
    clock.attachMain(game, 600);
    clock.attachCamera("cam", cam, 0);
    // The session starts at its start, not where the game feed does.
    expect(clock.time()).toBe(0);
    expect(game.visible).toBe(false);
    expect(clock.duration()).toBe(900);

    clock.seek(599);
    clock.play();
    expect(game.isPaused).toBe(true);
    expect(cam.isPaused).toBe(false);
    timer.pass(1500);
    // The game video took over at 600.5 and plays; the timer is no longer needed.
    expect(game.visible).toBe(true);
    expect(game.currentTime).toBe(0.5);
    expect(game.isPaused).toBe(false);
    expect(timer.running()).toBe(false);
    game.advance(10);
    expect(clock.time()).toBe(610.5);
    expect(cam.currentTime).toBeCloseTo(610.5, 5);

    // Back to before it began: the game goes out of the picture and the clock keeps playing.
    clock.seek(100);
    expect(game.visible).toBe(false);
    expect(game.isPaused).toBe(true);
    expect(clock.time()).toBe(100);
    expect(clock.paused()).toBe(false);
    timer.pass(1000);
    expect(clock.time()).toBe(101);
    clock.pause();
  });

  it("plays on past the end of a game video that is shorter than the session", () => {
    const timer = manualTimer();
    const clock = new SessionClock({ length: 700, now: timer.now, every: timer.every });
    const game = new FakePlayer(600);
    clock.attachMain(game, 0);
    clock.seek(599);
    clock.play();
    game.currentTime = 600;
    game.isPaused = true;
    game.emit("ended");
    expect(clock.paused()).toBe(false);
    timer.pass(4000);
    expect(clock.time()).toBeCloseTo(604, 3);
    clock.pause();
  });

  it("keeps the place and keeps playing across a game video that failed and was replaced", () => {
    const { clock, game, early } = setup();
    clock.seek(120);
    clock.play();
    game.advance(3);
    // Its link expired: the element reports an error and its own time is no longer to be trusted.
    game.emit("error");
    game.currentTime = 0;
    expect(clock.time()).toBe(123);
    expect(clock.paused()).toBe(true);
    expect(early.isPaused).toBe(true);

    const reloaded = new FakePlayer(600);
    clock.attachMain(reloaded, 0);
    expect(reloaded.currentTime).toBe(123);
    expect(reloaded.isPaused).toBe(false);
    expect(early.isPaused).toBe(false);
  });

  it("tells listeners about changes until they unsubscribe", () => {
    const { clock } = setup();
    const listener = vi.fn();
    const stop = clock.subscribe(listener);
    clock.seek(5);
    expect(listener).toHaveBeenCalled();
    stop();
    listener.mockClear();
    clock.seek(6);
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("placement", () => {
  const box = { width: 1280, height: 720 };
  const aspect = 9 / 16;

  it("turns fractions into pixels and back", () => {
    const p = { x: 0.25, y: 0.5, w: 0.2 };
    const rect = placementToPixels(p, box, aspect);
    expect(rect).toEqual({ left: 320, top: 360, width: 256, height: 144 });
    expect(pixelsToPlacement(rect, box)).toEqual(p);
  });

  it("clamps pixels outside the contract's ranges", () => {
    expect(pixelsToPlacement({ left: -5000, top: 5000, width: 1 }, box)).toEqual({ x: -1, y: 1, w: 0.02 });
    expect(pixelsToPlacement({ left: 0, top: 0, width: 99999 }, box).w).toBe(1);
    expect(clampPlacement({ x: 3, y: -3, w: 0 })).toEqual({ x: LIMITS.x[1], y: LIMITS.y[0], w: LIMITS.w[0] });
  });

  it("works out a camera's height in the frame from its shape", () => {
    expect(heightFraction(0.2, aspect, box)).toBeCloseTo(0.2);
    // A portrait camera is taller than it is wide.
    expect(heightFraction(0.2, 16 / 9, box)).toBeCloseTo(0.632, 3);
  });

  it("moves by the drag distance as a fraction of the frame", () => {
    const moved = moveCam({ x: 0.1, y: 0.1, w: 0.2 }, 128, -36, box, aspect);
    expect(moved.x).toBeCloseTo(0.2);
    expect(moved.y).toBeCloseTo(0.05);
    expect(moved.w).toBe(0.2);
  });

  it("lets a camera hang off the frame but keeps a sliver on screen", () => {
    const start = { x: 0.1, y: 0.1, w: 0.2 };
    const farLeftUp = moveCam(start, -99999, -99999, box, aspect);
    expect(farLeftUp.x).toBeCloseTo(-0.15);
    expect(farLeftUp.y).toBeCloseTo(-0.15);
    const farRightDown = moveCam(start, 99999, 99999, box, aspect);
    expect(farRightDown.x).toBeCloseTo(0.95);
    expect(farRightDown.y).toBeCloseTo(0.95);
  });

  it("never leaves the contract's range, even for a very tall camera", () => {
    const moved = moveCam({ x: 0, y: 0, w: 1 }, 0, -99999, box, 3);
    expect(moved.y).toBe(-1);
  });

  it("resizes by the horizontal drag, between a grabbable minimum and the full width", () => {
    const start = { x: 0.1, y: 0.1, w: 0.2 };
    expect(resizeCam(start, 128, box).w).toBeCloseTo(0.3);
    expect(resizeCam(start, -99999, box).w).toBe(0.06);
    expect(resizeCam(start, 99999, box).w).toBe(1);
    expect(resizeCam(start, 128, box)).toMatchObject({ x: 0.1, y: 0.1 });
  });

  it("ignores a drag when the frame has no size yet", () => {
    const start = { x: 0.1, y: 0.1, w: 0.2 };
    expect(moveCam(start, 10, 10, { width: 0, height: 0 }, aspect)).toBe(start);
    expect(resizeCam(start, 10, { width: 0, height: 0 })).toBe(start);
  });

  it("gives every default placement a different spot inside the contract's ranges", () => {
    const spots = Array.from({ length: 8 }, (_, i) => defaultPlacement(i));
    expect(new Set(spots.map((p) => `${p.x},${p.y}`)).size).toBe(8);
    for (const p of spots) expect(clampPlacement(p)).toEqual(p);
  });

  it("starts with defaults: the first eight cameras on, the rest off", () => {
    const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    const cams = initialCams(ids, parseSavedLayout(null));
    expect(cams.map((c) => c.trackId)).toEqual(ids);
    expect(cams.map((c) => c.on)).toEqual([true, true, true, true, true, true, true, true, false]);
  });

  it("restores a remembered layout and puts cameras it has not seen at the back", () => {
    const saved = toSavedLayout([
      { trackId: "b", on: false, placement: { x: 0.5, y: 0.5, w: 0.3 } },
      { trackId: "a", on: true, placement: { x: 0.1, y: 0.2, w: 0.25 } },
    ]);
    const cams = initialCams(["a", "b", "c"], parseSavedLayout(JSON.stringify(saved)));
    expect(cams.map((c) => c.trackId)).toEqual(["b", "a", "c"]);
    expect(cams[0]).toEqual({ trackId: "b", on: false, placement: { x: 0.5, y: 0.5, w: 0.3 } });
    expect(cams[2]?.placement).toEqual(defaultPlacement(2));
  });

  it("survives a damaged memory", () => {
    expect(parseSavedLayout("not json")).toEqual({ pos: {}, on: {}, order: [] });
    expect(parseSavedLayout('{"pos":{"a":{"x":"1"},"b":{"x":9,"y":0,"w":0.5}},"on":{"a":"yes"},"order":[1,"b"]}')).toEqual({
      pos: { b: { x: 1, y: 0, w: 0.5 } },
      on: {},
      order: ["b"],
    });
  });
});

describe("clip requests", () => {
  const layout: ClipLayout = { gameTrackId: id(1), cams: [], audioTrackIds: [id(1)] };

  it("accepts a normal range", () => {
    expect(validateClip({ inPoint: 5, outPoint: 35, layout })).toBeUndefined();
    expect(validateClip({ inPoint: 0, outPoint: MAX_CLIP_SECONDS, layout })).toBeUndefined();
  });
  it("refuses a missing point", () => {
    expect(validateClip({ inPoint: null, outPoint: 5, layout })).toMatch(/In and an Out/);
    expect(validateClip({ inPoint: 5, outPoint: null, layout })).toMatch(/In and an Out/);
  });
  it("refuses Out at or before In", () => {
    expect(validateClip({ inPoint: 5, outPoint: 5, layout })).toBe("Out must be after In.");
    expect(validateClip({ inPoint: 5, outPoint: 4, layout })).toBe("Out must be after In.");
  });
  it("refuses more than ten minutes", () => {
    expect(validateClip({ inPoint: 0, outPoint: 600.01, layout })).toBe("Clips can be at most 10 minutes.");
  });
  it("refuses a clip of nothing and one with too many boxes", () => {
    expect(validateClip({ inPoint: 0, outPoint: 5, layout: { cams: [], audioTrackIds: [] } })).toMatch(/at least one/);
    const cams = Array.from({ length: 9 }, (_, i) => ({ trackId: id(10 + i), x: 0, y: 0, w: 0.2 }));
    expect(validateClip({ inPoint: 0, outPoint: 5, layout: { ...layout, cams } })).toMatch(/at most 8 boxes/);
  });

  it("builds the layout from what is switched on, in drawing order", () => {
    const built = buildLayout({
      gameTrackId: undefined,
      cams: [
        { trackId: id(2), on: true, placement: { x: 0.1, y: 0.2, w: 0.3 } },
        { trackId: id(3), on: false, placement: { x: 0, y: 0, w: 0.2 } },
        { trackId: id(4), on: true, placement: { x: -0.1, y: 0.5, w: 0.25 } },
      ],
      audioTrackIds: [id(5)],
    });
    expect(built).toEqual({
      cams: [
        { trackId: id(2), x: 0.1, y: 0.2, w: 0.3 },
        { trackId: id(4), x: -0.1, y: 0.5, w: 0.25 },
      ],
      audioTrackIds: [id(5)],
    });
    // A cameras-only clip has no game key at all, as the contract wants.
    expect("gameTrackId" in built).toBe(false);
  });

  it("gives an untitled clip a title, since the API needs one", () => {
    expect(clipTitle("  My clip ", 75)).toBe("My clip");
    expect(clipTitle("   ", 75)).toBe("Clip at 1:15");
    expect(clipTitle("x".repeat(150), 0)).toHaveLength(100);
    expect(buildRequest("", 75, 80, layout)).toEqual({ title: "Clip at 1:15", start: 75, end: 80, layout });
  });

  it("keeps dragged In and Out points from crossing or leaving the session", () => {
    expect(dragInPoint(50, 40)).toBeCloseTo(39.95);
    expect(dragInPoint(-3, null)).toBe(0);
    expect(dragOutPoint(10, 40, 100)).toBeCloseTo(40.05);
    expect(dragOutPoint(500, 40, 100)).toBe(100);
  });

  it("says a clip's state in words", () => {
    expect(describeStatus({ status: "rendering" })).toBe("Rendering…");
    expect(describeStatus({ status: "ready" })).toBe("Ready");
    expect(describeStatus({ status: "failed", failure: "no video stream" })).toBe("Failed: no video stream");
    expect(describeStatus({ status: "failed" })).toBe("Failed");
  });

  it("makes the share link absolute on the given origin", () => {
    expect(shareUrl("/c/abc", "https://clips.example")).toBe("https://clips.example/c/abc");
  });
});

describe("pollClip", () => {
  const clip = (status: ClipSummary["status"]) => ({ id: id(9), status }) as ClipSummary;
  const signal = () => new AbortController().signal;

  it("asks until the clip is no longer rendering", async () => {
    const get = vi
      .fn<() => Promise<ClipSummary>>()
      .mockResolvedValueOnce(clip("rendering"))
      .mockResolvedValueOnce(clip("rendering"))
      .mockResolvedValueOnce(clip("ready"));
    expect(await pollClip({ get, intervalMs: 1, signal: signal() })).toEqual({ kind: "finished", clip: clip("ready") });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("returns a failed clip too", async () => {
    const get = vi.fn<() => Promise<ClipSummary>>().mockResolvedValue(clip("failed"));
    expect(await pollClip({ get, intervalMs: 1, signal: signal() })).toEqual({ kind: "finished", clip: clip("failed") });
  });

  it("rides out a few failed requests", async () => {
    const get = vi
      .fn<() => Promise<ClipSummary>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(clip("ready"));
    expect((await pollClip({ get, intervalMs: 1, signal: signal(), maxErrors: 2 })).kind).toBe("finished");
  });

  it("gives up after too many failures in a row", async () => {
    const get = vi.fn<() => Promise<ClipSummary>>().mockRejectedValue(new Error("offline"));
    await expect(pollClip({ get, intervalMs: 1, signal: signal(), maxErrors: 2 })).rejects.toThrow("offline");
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("stops asking when aborted", async () => {
    const controller = new AbortController();
    const get = vi.fn<() => Promise<ClipSummary>>().mockResolvedValue(clip("rendering"));
    const result = pollClip({ get, intervalMs: 60_000, signal: controller.signal });
    controller.abort();
    expect(await result).toEqual({ kind: "aborted" });
    expect(get).not.toHaveBeenCalled();
  });

  it("says the clip was deleted when the API no longer has it, without asking again", async () => {
    const get = vi.fn<() => Promise<ClipSummary>>().mockResolvedValueOnce(clip("rendering")).mockRejectedValue({ _tag: "NotFound" });
    expect(await pollClip({ get, intervalMs: 1, signal: signal() })).toEqual({ kind: "deleted" });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("gives up on a clip that is still rendering after the time limit", async () => {
    let time = 0;
    const get = vi.fn(async () => {
      time += 400;
      return clip("rendering");
    });
    expect(await pollClip({ get, intervalMs: 1, signal: signal(), limitMs: 1000, now: () => time })).toEqual({
      kind: "timedOut",
    });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("stops at once on a failure that asking again cannot fix", async () => {
    const get = vi.fn<() => Promise<ClipSummary>>().mockRejectedValue({ _tag: "Unauthorized" });
    await expect(
      pollClip({ get, intervalMs: 1, signal: signal(), fatal: (error) => (error as { _tag?: string })._tag === "Unauthorized" }),
    ).rejects.toEqual({ _tag: "Unauthorized" });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("asks again after an answer it was told not to use", async () => {
    const get = vi
      .fn<() => Promise<ClipSummary | undefined>>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(clip("ready"));
    expect((await pollClip({ get, intervalMs: 1, signal: signal() })).kind).toBe("finished");
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe("matches", () => {
  const match = (n: number, startedAt: number, endedAt?: number, mode?: string) => ({
    id: id(n),
    sessionId: id(1),
    startedAt,
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(mode === undefined ? {} : { mode }),
  });

  it("numbers them in start order and says start, length and mode", () => {
    expect(matchLines([match(2, 65, 245.9, "Stock"), match(3, 3700)])).toEqual([
      { id: id(2), name: "Match 1", startedAt: 65, start: "1:05", length: "3:00", mode: "Stock" },
      { id: id(3), name: "Match 2", startedAt: 3700, start: "1:01:40", length: "in progress", mode: undefined },
    ]);
  });

  it("offers the ended matches to play once one has been cut, numbered as everywhere else", () => {
    const cut = (n: number) => ({ cut: { url: `https://bucket.example/m${n}.mp4?signed`, from: 0, to: 1 } });
    const matches = [{ ...match(2, 65, 245.9), ...cut(2) }, match(3, 300, 400), match(4, 500)];
    expect(cutLines(matches)).toEqual([
      { id: id(2), name: "Match 1", start: "1:05", length: "3:00", url: "https://bucket.example/m2.mp4?signed" },
      // Ended and not cut yet: listed, with nothing to play.
      { id: id(3), name: "Match 2", start: "5:00", length: "1:40", url: undefined },
    ]);
    // Nothing is offered while no match has a cut (and with LiveKit none ever has).
    expect(cutLines([match(2, 65, 245.9), match(3, 300)])).toEqual([]);
    expect(cutLines([])).toEqual([]);
  });

  it("places a match on the timeline; one without an end runs to the end", () => {
    expect(matchSpan({ startedAt: 250, endedAt: 500 }, 1000)).toEqual({ left: 25, width: 25 });
    expect(matchSpan({ startedAt: 900 }, 1000)).toEqual({ left: 90, width: 10 });
    // Never outside the bar, and nothing when the length is unknown.
    expect(matchSpan({ startedAt: 900, endedAt: 1500 }, 1000)).toEqual({ left: 90, width: 10 });
    expect(matchSpan({ startedAt: 10, endedAt: 20 }, 0)).toEqual({ left: 0, width: 0 });
  });
});

describe("a failed video", () => {
  it("is answered with fresh links, once at a time", () => {
    expect(onMediaError({ kind: "ok" }, 5000)).toBe("refresh");
    expect(onMediaError({ kind: "refreshing" }, 5000)).toBe("ignore");
    expect(onMediaError({ kind: "failed", message: "no" }, 5000)).toBe("ignore");
  });

  it("is given up on when the links are fresh, and refreshed again once they have aged", () => {
    expect(onMediaError({ kind: "ok", refreshedAt: 1000 }, 1000 + FRESH_LINK_MS - 1)).toBe("giveUp");
    expect(onMediaError({ kind: "ok", refreshedAt: 1000 }, 1000 + FRESH_LINK_MS)).toBe("refresh");
  });
});

describe("keyAction", () => {
  it("maps the old site's shortcuts", () => {
    expect(keyAction({ key: "i" })).toEqual({ type: "setIn" });
    expect(keyAction({ key: "O" })).toEqual({ type: "setOut" });
    expect(keyAction({ key: "," })).toEqual({ type: "frame", frames: -1 });
    expect(keyAction({ key: "." })).toEqual({ type: "frame", frames: 1 });
    expect(keyAction({ key: " ", tag: "BODY" })).toEqual({ type: "toggle" });
  });
  it("steps with the arrow keys, further with shift", () => {
    expect(keyAction({ key: "ArrowLeft" })).toEqual({ type: "step", seconds: -1 });
    expect(keyAction({ key: "ArrowRight", shiftKey: true })).toEqual({ type: "step", seconds: 5 });
  });
  it("stays out of the way while typing", () => {
    expect(keyAction({ key: "i", tag: "INPUT", inputType: "text" })).toBeUndefined();
    expect(keyAction({ key: " ", tag: "TEXTAREA" })).toBeUndefined();
    expect(keyAction({ key: "o", tag: "DIV", editable: true })).toBeUndefined();
  });
  it("leaves space and arrows to a focused control, but letters still work on a checkbox", () => {
    expect(keyAction({ key: " ", tag: "BUTTON" })).toBeUndefined();
    expect(keyAction({ key: "ArrowRight", tag: "VIDEO" })).toBeUndefined();
    expect(keyAction({ key: "ArrowLeft", tag: "SELECT" })).toBeUndefined();
    expect(keyAction({ key: " ", tag: "INPUT", inputType: "checkbox" })).toBeUndefined();
    expect(keyAction({ key: "i", tag: "INPUT", inputType: "checkbox" })).toEqual({ type: "setIn" });
  });
  it("ignores browser shortcuts and other keys", () => {
    expect(keyAction({ key: "i", ctrlKey: true })).toBeUndefined();
    expect(keyAction({ key: "o", metaKey: true })).toBeUndefined();
    expect(keyAction({ key: "x" })).toBeUndefined();
  });
});

describe("errors", () => {
  it("recognises the API's not-found by its tag", () => {
    expect(isNotFound({ _tag: "NotFound" })).toBe(true);
    expect(isNotFound({ _tag: "BadRequest" })).toBe(false);
    expect(isNotFound(new Error("NotFound"))).toBe(false);
    expect(isNotFound(undefined)).toBe(false);
  });
  it("puts errors into words", () => {
    expect(errorMessage({ _tag: "BadRequest" })).toMatch(/refused/);
    expect(errorMessage(new Error("Failed to fetch"))).toBe("Failed to fetch");
    expect(errorMessage(null)).toMatch(/went wrong/);
  });
});

describe("boxes that are game feeds", () => {
  it("starts game feeds switched off, behind nothing, each in its own spot", () => {
    const boxes = initialCams(["cam"], parseSavedLayout(null), ["g1", "g2"]);
    expect(boxes.map((box) => [box.trackId, box.on])).toEqual([
      ["cam", true],
      ["g1", false],
      ["g2", false],
    ]);
    expect(boxes[1]?.placement).not.toEqual(boxes[2]?.placement);
    for (const box of boxes) expect(clampPlacement(box.placement)).toEqual(box.placement);
  });

  it("starts the first eight cameras on, the rest off", () => {
    const ids = Array.from({ length: 10 }, (_, i) => `cam${i}`);
    expect(initialCams(ids, parseSavedLayout(null)).filter((box) => box.on)).toHaveLength(MAX_BOXES);
    expect(MAX_BOXES).toBe(8);
  });

  it("still loads a layout saved before boxes could be game feeds", () => {
    // Exactly what the page wrote before: cameras only, and no word on the main picture.
    const old = '{"pos":{"a":{"x":0.4,"y":0.3,"w":0.25}},"on":{"a":true,"b":false},"order":["b","a"]}';
    const saved = parseSavedLayout(old);
    expect(saved).toEqual({ pos: { a: { x: 0.4, y: 0.3, w: 0.25 } }, on: { a: true, b: false }, order: ["b", "a"] });
    expect("main" in saved).toBe(false);
    const boxes = initialCams(["a", "b"], saved, ["g1", "g2"]);
    // The cameras are where they were left; the game feeds it never knew go on top, switched off.
    expect(boxes.map((box) => [box.trackId, box.on])).toEqual([
      ["b", false],
      ["a", true],
      ["g1", false],
      ["g2", false],
    ]);
    expect(boxes[1]?.placement).toEqual({ x: 0.4, y: 0.3, w: 0.25 });
  });

  it("remembers the main picture, and drops one that is not the right shape", () => {
    const boxes = [{ trackId: "g2", on: true, placement: { x: 0.5, y: 0.25, w: 0.5 } }];
    const text = JSON.stringify(toSavedLayout(boxes, { trackId: "g1", shown: false }));
    expect(parseSavedLayout(text).main).toEqual({ trackId: "g1", shown: false });
    expect(parseSavedLayout(text).on).toEqual({ g2: true });
    expect("main" in parseSavedLayout('{"main":{"trackId":"g1","shown":"no"}}')).toBe(false);
    expect(parseSavedLayout('{"main":{"trackId":7,"shown":true}}').main).toEqual({ shown: true });
    expect("main" in toSavedLayout(boxes)).toBe(false);
  });

  it("refuses more than eight boxes and says how many there are", () => {
    const layout: ClipLayout = { gameTrackId: id(1), cams: [], audioTrackIds: [] };
    const boxes = (n: number) => Array.from({ length: n }, (_, i) => ({ trackId: id(10 + i), x: 0, y: 0, w: 0.2 }));
    expect(validateClip({ inPoint: 0, outPoint: 5, layout: { ...layout, cams: boxes(8) } })).toBeUndefined();
    const problem = validateClip({ inPoint: 0, outPoint: 5, layout: { ...layout, cams: boxes(9) } });
    expect(problem).toMatch(/at most 8 boxes/);
    expect(problem).toMatch(/this one has 9/);
  });
});

describe("ready-made layouts on the stage", () => {
  const G1 = id(1);
  const G2 = id(2);
  const CAM = id(3);
  const MIC = id(4);
  const tracks = [
    { trackId: G1, kind: "game" as const, width: 1280, height: 720, hasAudio: true },
    { trackId: G2, kind: "game" as const, width: 1280, height: 720, hasAudio: false },
    { trackId: CAM, kind: "camera" as const, width: 640, height: 480, hasAudio: false },
    { trackId: MIC, kind: "mic" as const, hasAudio: true },
  ];
  const preset = (presetId: string, main?: Id) => {
    const found = layoutPresets(tracks, main).find((candidate) => candidate.id === presetId);
    if (!found) throw new Error(`no preset ${presetId}`);
    return found.layout;
  };
  const start: StageState = {
    gameId: G1,
    includeGame: true,
    boxes: [
      { trackId: CAM, on: true, placement: { x: 0.02, y: 0.02, w: 0.2 } },
      { trackId: G1, on: false, placement: { x: 0.68, y: 0.02, w: 0.3 } },
      { trackId: G2, on: false, placement: { x: 0.68, y: 0.34, w: 0.3 } },
    ],
  };

  it("sets the stage to side by side: no main picture, both feeds as boxes where the layout puts them", () => {
    const layout = preset("side-by-side");
    const stage = applyLayout(layout, start);
    expect(stage.includeGame).toBe(false);
    // The chosen feed stays chosen; it is only not the main picture.
    expect(stage.gameId).toBe(G1);
    expect(stage.boxes.map((box) => box.trackId)).toEqual(layout.cams.map((cam) => cam.trackId));
    expect(stage.boxes.every((box) => box.on)).toBe(true);
    expect(stage.boxes[0]).toEqual({ trackId: G1, on: true, placement: { x: 0, y: 0.25, w: 0.5 } });
    expect(stage.boxes[1]).toEqual({ trackId: G2, on: true, placement: { x: 0.5, y: 0.25, w: 0.5 } });

    // What goes out is the layout that came in.
    const picture = stagePicture(stage);
    expect(picture.gameTrackId).toBeUndefined();
    expect(picture.leaderId).toBeUndefined();
    expect(
      buildLayout({
        gameTrackId: picture.gameTrackId as Id | undefined,
        cams: picture.boxes.map((box) => ({ ...box, trackId: box.trackId as Id })),
        audioTrackIds: [G1, MIC],
      }),
    ).toEqual(layout);
  });

  it("sets the stage to picture in picture around the chosen feed", () => {
    const stage = applyLayout(preset("picture-in-picture", G2), start);
    expect(stage.gameId).toBe(G2);
    expect(stage.includeGame).toBe(true);
    // The other feed is the small one; the main feed's own box is off.
    expect(stage.boxes.filter((box) => box.on).map((box) => box.trackId)).toEqual([G1, CAM]);
    const picture = stagePicture(stage);
    expect(picture.gameTrackId).toBe(G2);
    expect(picture.leaderId).toBe(G2);
  });

  it("switches off what a layout leaves out but keeps its place, and ignores tracks the page cannot draw", () => {
    const layout: ClipLayout = {
      gameTrackId: G1,
      cams: [
        { trackId: id(99), x: 0, y: 0, w: 0.2 },
        { trackId: G2, x: 0.7, y: 0.02, w: 0.28 },
      ],
      audioTrackIds: [],
    };
    const stage = applyLayout(layout, start);
    expect(stage.boxes).toEqual([
      { trackId: CAM, on: false, placement: { x: 0.02, y: 0.02, w: 0.2 } },
      { trackId: G1, on: false, placement: { x: 0.68, y: 0.02, w: 0.3 } },
      { trackId: G2, on: true, placement: { x: 0.7, y: 0.02, w: 0.28 } },
    ]);
  });

  it("never draws one feed twice", () => {
    const both = start.boxes.map((box) => ({ ...box, on: true }));
    // Main picture on: its own box is not drawn or sent.
    const withMain = stagePicture({ gameId: G1, includeGame: true, boxes: both });
    expect(withMain.leaderId).toBe(G1);
    expect(withMain.boxes.filter((box) => box.on).map((box) => box.trackId)).toEqual([CAM, G2]);
    // Main picture off and the feed drawn as a box: no leader video beside it.
    const asBox = stagePicture({ gameId: G1, includeGame: false, boxes: both });
    expect(asBox.leaderId).toBeUndefined();
    expect(asBox.boxes.filter((box) => box.on)).toHaveLength(3);
    // Main picture off and no box of it: the video stays, hidden, for the sound.
    const hidden = stagePicture({ gameId: G1, includeGame: false, boxes: start.boxes });
    expect(hidden.leaderId).toBe(G1);
    expect(hidden.gameTrackId).toBeUndefined();
    // No game picture at all.
    expect(stagePicture({ gameId: undefined, includeGame: true, boxes: [] }).leaderId).toBeUndefined();
  });

  it("works out which sound a layout leaves out", () => {
    const layout: ClipLayout = { cams: [], audioTrackIds: [MIC] };
    expect([...audioOffFor(layout, [G1, MIC])]).toEqual([G1]);
    expect(audioOffFor({ cams: [], audioTrackIds: [G1, MIC] }, [G1, MIC]).size).toBe(0);
  });

  it("tells the core a track has a picture only when the page can show it", () => {
    const view = (more: object) => ({ trackId: G1, kind: "game" as const, label: "Switch", offset: 0, hasAudio: true, ...more });
    // Sound only: a size without a preview is not a picture here.
    expect(layoutTracks([view({ width: 1280, height: 720 })])).toEqual([{ trackId: G1, kind: "game", hasAudio: true }]);
    // A preview of unknown size is drawn 16:9.
    expect(layoutTracks([view({ previewUrl: "https://media.test/a.mp4" })])).toEqual([
      { trackId: G1, kind: "game", hasAudio: true, width: 16, height: 9 },
    ]);
    expect(layoutTracks([view({ previewUrl: "https://media.test/a.mp4", width: 640, height: 480 })])[0]).toMatchObject({
      width: 640,
      height: 480,
    });
  });
});

describe("suggested clips", () => {
  const made = (start: number, end: number, more: Partial<ClipSummary> = {}) =>
    ({ id: id(60), start, end, status: "ready", ...more }) as ClipSummary;
  const suggestion = { start: 753, end: 764 };

  it("takes a clip with the same start and end, to a tenth of a second, as the suggestion's", () => {
    expect(clipForSuggestion(suggestion, [made(753, 764)])?.id).toBe(id(60));
    expect(clipForSuggestion(suggestion, [made(753.1, 763.9)])).toBeDefined();
    expect(clipForSuggestion(suggestion, [made(753.11, 764)])).toBeUndefined();
    expect(clipForSuggestion(suggestion, [made(753, 764.2)])).toBeUndefined();
    expect(clipForSuggestion(suggestion, [])).toBeUndefined();
    // Tenths that are not exact in floating point still count.
    expect(clipForSuggestion({ start: 12.2, end: 23.2 }, [made(12.3, 23.3)])).toBeDefined();
  });

  it("does not count a failed clip, and takes the newest of several", () => {
    expect(clipForSuggestion(suggestion, [made(753, 764, { status: "failed" })])).toBeUndefined();
    expect(clipForSuggestion(suggestion, [made(753, 764, { status: "rendering" })])).toBeDefined();
    const clips = [made(753, 764, { status: "failed", id: id(63) }), made(753, 764, { id: id(62) }), made(753, 764, { id: id(61) })];
    expect(clipForSuggestion(suggestion, clips)?.id).toBe(id(62));
  });

  it("titles a suggested clip from its label and time, within what the API takes", () => {
    expect(suggestionTitle({ label: "Clip that!", at: 761.4 })).toBe("Clip that! at 12:41");
    expect(suggestionTitle({ label: "  ", at: 5 })).toBe("Highlight at 0:05");
    const long = suggestionTitle({ label: "x".repeat(100), at: 3725 });
    expect(long).toHaveLength(100);
    expect(long.endsWith(" at 1:02:05")).toBe(true);
  });

  it("shows a suggestion as label, moment and range", () => {
    expect(suggestionLine({ label: "Clip that!", at: 761, start: 753, end: 764 })).toBe("Clip that! · 12:41 · 12:33 to 12:44");
  });
});

describe("the clock when the game video leaves for good", () => {
  it("keeps playing on its own timer, with the boxes following", () => {
    let time = 0;
    let tick: (() => void) | undefined;
    const clock = new SessionClock({
      length: 600,
      now: () => time,
      every: (fn) => {
        tick = fn;
        return () => (tick = undefined);
      },
    });
    const game = new FakePlayer(600);
    const cam = new FakePlayer(600);
    const detach = clock.attachMain(game, 0);
    clock.attachCamera("cam", cam, 0);
    clock.seek(100);
    clock.play();
    game.advance(2);
    expect(clock.time()).toBe(102);

    // Side by side was picked: the game video goes, and comes back as a box.
    detach();
    const box = new FakePlayer(600);
    clock.attachCamera("game", box, 0);
    clock.carryOn();
    expect(clock.paused()).toBe(false);
    expect(clock.time()).toBe(102);
    expect(box.currentTime).toBe(102);
    expect(box.isPaused).toBe(false);
    expect(cam.isPaused).toBe(false);
    time += 1000;
    tick?.();
    expect(clock.time()).toBe(103);
  });

  it("stays paused when it was paused", () => {
    const clock = new SessionClock({ length: 600 });
    const game = new FakePlayer(600);
    const detach = clock.attachMain(game, 0);
    clock.seek(50);
    detach();
    clock.carryOn();
    expect(clock.paused()).toBe(true);
    expect(clock.time()).toBe(50);
    // And with a game video still there it does nothing at all.
    const again = new FakePlayer(600);
    clock.attachMain(again, 0);
    clock.play();
    clock.carryOn();
    expect(again.isPaused).toBe(false);
    expect(clock.time()).toBe(50);
  });
});
