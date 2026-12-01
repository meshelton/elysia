import type { ClipLayout, ClipSummary, Id } from "@smash-clips/core";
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
  clampPlacement,
  defaultPlacement,
  heightFraction,
  initialCams,
  LIMITS,
  moveCam,
  parseSavedLayout,
  pixelsToPlacement,
  placementToPixels,
  resizeCam,
  toSavedLayout,
} from "../src/features/viewer/placement.ts";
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

  it("starts with defaults: the first five cameras on, the rest off", () => {
    const cams = initialCams(["a", "b", "c", "d", "e", "f"], parseSavedLayout(null));
    expect(cams.map((c) => c.trackId)).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(cams.map((c) => c.on)).toEqual([true, true, true, true, true, false]);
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
  it("refuses a clip of nothing and one with too many cameras", () => {
    expect(validateClip({ inPoint: 0, outPoint: 5, layout: { cams: [], audioTrackIds: [] } })).toMatch(/at least one/);
    const cams = Array.from({ length: 6 }, (_, i) => ({ trackId: id(10 + i), x: 0, y: 0, w: 0.2 }));
    expect(validateClip({ inPoint: 0, outPoint: 5, layout: { ...layout, cams } })).toMatch(/at most 5 cameras/);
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
    expect((await pollClip({ get, intervalMs: 1, signal: signal() }))?.status).toBe("ready");
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("returns a failed clip too", async () => {
    const get = vi.fn<() => Promise<ClipSummary>>().mockResolvedValue(clip("failed"));
    expect((await pollClip({ get, intervalMs: 1, signal: signal() }))?.status).toBe("failed");
  });

  it("rides out a few failed requests", async () => {
    const get = vi
      .fn<() => Promise<ClipSummary>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(clip("ready"));
    expect((await pollClip({ get, intervalMs: 1, signal: signal(), maxErrors: 2 }))?.status).toBe("ready");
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
    expect(await result).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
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
