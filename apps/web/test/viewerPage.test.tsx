// @vitest-environment jsdom
import {
  type ClipSummary,
  highlightSuggestions,
  type Id,
  type Marker,
  type SessionDetail,
  type Timestamp,
  type TrackView,
} from "@smash-clips/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NotFound, Unauthorized } from "effect/http-api/HttpApiError";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onSignInExpired } from "../src/app/signedIn.ts";
import { FakePlayer } from "../src/features/viewer/fakePlayer.ts";
import { SessionPage } from "../src/features/viewer/index.tsx";
import { SessionView } from "../src/features/viewer/SessionView.tsx";
import type { ViewerDeps } from "../src/features/viewer/Viewer.tsx";
import { paths } from "../src/routes.ts";

// The API client is replaced whole: `run` hands the page this fake instead of
// the real client, and each test says what the endpoints answer.
const api = vi.hoisted(() => ({
  sessions: { get: vi.fn(), addMarker: vi.fn() },
  clips: { create: vi.fn(), get: vi.fn(), setVisibility: vi.fn() },
}));
vi.mock("../src/api.ts", () => ({
  run: (call: (client: typeof api) => unknown) => Promise.resolve().then(() => call(api)),
}));

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as Id;
const SESSION = id(1);
const GAME = id(10);
const GAME_2 = id(11);
const CAM_A = id(20);
const CAM_B = id(21);
const MIC = id(30);
const at = (iso: string) => iso as Timestamp;

const track = (trackId: Id, kind: TrackView["kind"], label: string, more: Partial<TrackView> = {}): TrackView => ({
  trackId,
  kind,
  label,
  offset: 0,
  hasAudio: false,
  ...(kind === "mic" ? {} : { previewUrl: `https://media.test/${trackId}.mp4`, width: 1280, height: 720 }),
  ...more,
});

const session = (more: Partial<SessionDetail> = {}): SessionDetail => ({
  id: SESSION,
  title: "Friday night",
  startedAt: at("2026-11-27T20:00:00Z"),
  status: "ready",
  duration: 3600,
  clipCount: 0,
  matches: [],
  tracks: [
    track(GAME, "game", "Switch", { hasAudio: true, fps: 60 }),
    track(CAM_A, "camera", "Ana", { offset: 0.5 }),
    track(CAM_B, "camera", "Ben", { offset: -2 }),
    track(MIC, "mic", "Ana mic", { hasAudio: true }),
  ],
  markers: [],
  clips: [],
  highlights: [],
  ...more,
});

const clip = (clipId: Id, more: Partial<ClipSummary> = {}): ClipSummary => ({
  id: clipId,
  sessionId: SESSION,
  title: "Nice combo",
  status: "ready",
  start: 5,
  end: 10,
  public: false,
  createdAt: at("2026-11-28T10:00:00Z"),
  createdByUserId: "user-1",
  url: `https://media.test/clips/${clipId}.mp4`,
  ...more,
});

/** The fake videos, by track id, as the page created them. */
let players: Map<string, FakePlayer>;
const player = (trackId: string): FakePlayer => {
  const found = players.get(trackId);
  if (!found) throw new Error(`no video on the page for track ${trackId}`);
  return found;
};

/** The page's dependencies in tests: fake videos, and a short wait between questions about a clip. */
const testDeps = (more: Partial<ViewerDeps> = {}): ViewerDeps => ({
  createPlayer: (video) => {
    const fake = new FakePlayer(3600);
    players.set(video.dataset.trackId ?? "", fake);
    return fake;
  },
  pollMs: 5,
  ...more,
});

const open = async (detail: SessionDetail = session(), more: Partial<ViewerDeps> = {}) => {
  api.sessions.get.mockResolvedValue(detail);
  const user = userEvent.setup();
  render(<SessionView sessionId={detail.id} deps={testDeps(more)} />);
  await screen.findByRole("heading", { name: detail.title });
  // The page attaches a player to each video just after the videos appear.
  // Wait for that, or a test on a busy machine can ask for a player too early.
  await waitFor(() => {
    const videos = document.querySelectorAll("video").length;
    if (players.size < videos) throw new Error(`${players.size} of ${videos} players attached`);
  });
  return user;
};

/** Move the timeline as the user would by seeking the game video. */
const seekTo = (time: number) => act(() => player(GAME).seek(time));

beforeEach(() => {
  players = new Map();
  localStorage.clear();
  for (const group of Object.values(api)) for (const endpoint of Object.values(group)) endpoint.mockReset();
});
afterEach(cleanup);

describe("the session page's states", () => {
  it("says it is loading, then shows the player", async () => {
    let answer: (detail: SessionDetail) => void = () => {};
    api.sessions.get.mockReturnValue(new Promise<SessionDetail>((resolve) => (answer = resolve)));
    render(<SessionPage sessionId={SESSION} />);
    expect(screen.getByRole("status").textContent).toBe("Loading session…");
    expect(screen.queryByLabelText(/Game video/)).toBeNull();

    await act(async () => answer(session()));
    expect(screen.getByRole("heading", { name: "Friday night" })).toBeTruthy();
    expect(api.sessions.get).toHaveBeenCalledWith({ params: { sessionId: SESSION } });
    const game = screen.getByLabelText("Game video: Switch") as HTMLVideoElement;
    expect(game.getAttribute("src")).toBe(`https://media.test/${GAME}.mp4`);
    // Both cameras are laid over it; the mic has no picture.
    expect(document.querySelectorAll("[data-cam]")).toHaveLength(2);
    expect(document.querySelectorAll("video")).toHaveLength(3);
  });

  it("shows not found for a missing or deleted session", async () => {
    api.sessions.get.mockRejectedValue(new NotFound());
    render(<SessionPage sessionId={SESSION} />);
    expect(await screen.findByRole("heading", { name: "Session not found" })).toBeTruthy();
    expect(document.querySelector("video")).toBeNull();
  });

  it("shows not found without asking when the address is not an id", async () => {
    render(<SessionPage sessionId="not-an-id" />);
    expect(await screen.findByRole("heading", { name: "Session not found" })).toBeTruthy();
    expect(api.sessions.get).not.toHaveBeenCalled();
  });

  it.each([
    ["recording", /still being recorded/],
    ["assembling", /being put together/],
  ] as const)("shows the status of a session that is %s instead of a player", async (status, text) => {
    await open(session({ status, duration: undefined }));
    expect(screen.getByRole("status").textContent).toMatch(text);
    expect(document.querySelector("video")).toBeNull();
    expect(screen.queryByRole("button", { name: "Make clip" })).toBeNull();
  });

  it("plays the matches cut during the night while the session is not ready yet", async () => {
    const cutMatch = { id: "00000000-0000-4000-8000-0000000000a1", sessionId: SESSION, startedAt: 60, endedAt: 240, cut: { url: "https://bucket.example/cut.mp4?signed", from: 60, to: 240 } };
    const user = await open(session({ status: "recording", duration: undefined, matches: [cutMatch as never] }));
    const list = within(screen.getByRole("region", { name: "Matches so far" }));
    expect(list.getByText(/Match 1 · 1:00 · 3:00/)).toBeTruthy();
    expect(document.querySelector("video")).toBeNull();
    const play = list.getByRole("button", { name: "Play Match 1" });
    expect(play.getAttribute("aria-expanded")).toBe("false");
    await user.click(play);
    const video = screen.getByLabelText("Match 1, cut during the night") as HTMLVideoElement;
    expect(video.getAttribute("src")).toBe("https://bucket.example/cut.mp4?signed");
    expect(list.getByRole("button", { name: "Close Match 1" }).getAttribute("aria-expanded")).toBe("true");
    await user.click(list.getByRole("button", { name: "Close Match 1" }));
    expect(document.querySelector("video")).toBeNull();
  });

  it("checks again when asked, and opens the player once the session is ready", async () => {
    const user = await open(session({ status: "assembling" }));
    api.sessions.get.mockResolvedValue(session());
    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByLabelText("Game video: Switch")).toBeTruthy();
  });

  it("shows other failures with a way to retry, not as not found", async () => {
    api.sessions.get.mockRejectedValue(new Error("Failed to fetch"));
    render(<SessionPage sessionId={SESSION} />);
    expect((await screen.findByRole("alert")).textContent).toBe("Failed to fetch");
    expect(screen.queryByRole("heading", { name: "Session not found" })).toBeNull();
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
  });
});

describe("playback", () => {
  it("moves every visible camera to the right time for its offset on a seek", async () => {
    const user = await open();
    await user.click(screen.getByRole("button", { name: "Forward 5 seconds" }));
    await user.click(screen.getByRole("button", { name: "Forward 5 seconds" }));
    expect(player(GAME).currentTime).toBe(10);
    expect(player(CAM_A).currentTime).toBe(9.5);
    expect(player(CAM_B).currentTime).toBe(12);
    expect(screen.getByTestId("now").textContent).toBe("0:10.00 / 1:00:00");
  });

  it("stops moving a hidden camera, and brings it to the right time when shown again", async () => {
    const user = await open();
    await user.click(screen.getByRole("checkbox", { name: "Ben cam" }));
    expect(document.querySelector(`[data-cam="${CAM_B}"]`)).toBeNull();
    const hidden = player(CAM_B);
    const leftAt = hidden.currentTime;
    await seekTo(100);
    expect(hidden.currentTime).toBe(leftAt);
    expect(player(CAM_A).currentTime).toBe(99.5);

    await user.click(screen.getByRole("checkbox", { name: "Ben cam" }));
    expect(document.querySelector(`[data-cam="${CAM_B}"]`)).not.toBeNull();
    expect(player(CAM_B)).not.toBe(hidden);
    expect(player(CAM_B).currentTime).toBe(102);
  });

  it("keeps a camera hidden and still before its own start", async () => {
    const user = await open();
    await user.click(screen.getByRole("button", { name: "▶ Play" }));
    // At session time 0 Ana's camera (offset 0.5) has no picture yet.
    expect(player(CAM_A).visible).toBe(false);
    expect(player(CAM_A).isPaused).toBe(true);
    expect(player(CAM_B).isPaused).toBe(false);
    await act(() => player(GAME).advance(1));
    expect(player(CAM_A).visible).toBe(true);
    expect(player(CAM_A).isPaused).toBe(false);
    expect(player(CAM_A).currentTime).toBe(0.5);
  });

  it("plays and pauses everything from the play button, and sets the rate on every video", async () => {
    const user = await open();
    // Past the start of every camera (Ana's begins half a second in).
    await seekTo(10);
    await user.click(screen.getByRole("button", { name: "▶ Play" }));
    expect([GAME, CAM_A, CAM_B].map((t) => player(t).isPaused)).toEqual([false, false, false]);
    await user.click(screen.getByRole("button", { name: "❚❚ Pause" }));
    expect([GAME, CAM_A, CAM_B].map((t) => player(t).isPaused)).toEqual([true, true, true]);

    await user.selectOptions(screen.getByRole("combobox", { name: "Speed" }), "0.5");
    expect([GAME, CAM_A, CAM_B].map((t) => player(t).playbackRate)).toEqual([0.5, 0.5, 0.5]);
  });

  it("lets the viewer pick between game tracks and keeps the place", async () => {
    const detail = session();
    const user = await open({
      ...detail,
      tracks: [...detail.tracks, track(GAME_2, "game", "Ben's POV", { offset: 1 })],
    });
    await seekTo(60);
    await user.selectOptions(screen.getByRole("combobox", { name: "Game view" }), GAME_2);
    expect(screen.getByLabelText("Game video: Ben's POV")).toBeTruthy();
    expect(screen.queryByLabelText("Game video: Switch")).toBeNull();
    expect(player(GAME_2).currentTime).toBe(59);
    // The cameras now follow the new game video.
    await act(() => player(GAME_2).seek(29));
    expect(player(CAM_A).currentTime).toBe(29.5);
  });

  it("has no game picker for a single game track", async () => {
    await open();
    expect(screen.queryByRole("combobox", { name: "Game view" })).toBeNull();
  });

  it("follows the keyboard: space, arrows, frame steps, I and O", async () => {
    const user = await open();
    await user.keyboard(" ");
    expect(player(GAME).isPaused).toBe(false);
    await user.keyboard(" ");
    expect(player(GAME).isPaused).toBe(true);

    await user.keyboard("{ArrowRight}{ArrowRight}{Shift>}{ArrowRight}{/Shift}{ArrowLeft}");
    expect(player(GAME).currentTime).toBe(6);
    await user.keyboard("i");
    // One frame of a 60 fps track.
    await user.keyboard(".");
    expect(player(GAME).currentTime).toBeCloseTo(6 + 1 / 60);
    await user.keyboard("{ArrowRight}{ArrowRight}o");
    expect(screen.getByTestId("clip-length").textContent).toBe("0:02.02");
  });

  it("does not treat typing in the title box as shortcuts", async () => {
    const user = await open();
    await user.type(screen.getByRole("textbox", { name: "Clip title" }), "oi oi");
    expect(player(GAME).isPaused).toBe(true);
    expect(screen.getByTestId("clip-length").textContent).toBe("--");
  });
});

describe("markers", () => {
  const marker = (n: number, time: number, label: string): Marker => ({ markerId: id(n), at: time, label, source: "user" });

  it("lists markers in time order and jumps on a click", async () => {
    const user = await open(session({ markers: [marker(41, 300, "Game 2"), marker(40, 65, "Game 1")] }));
    const buttons = within(screen.getByRole("list", { name: "Markers" })).getAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual(["Game 1 (1:05)", "Game 2 (5:00)"]);
    await user.click(buttons[1]!);
    expect(player(GAME).currentTime).toBe(300);
    expect(player(CAM_B).currentTime).toBe(302);
  });

  it("adds a marker at the current time and shows it in the list", async () => {
    const user = await open(session({ markers: [marker(40, 65, "Game 1")] }));
    api.sessions.addMarker.mockImplementation(async ({ payload }) => marker(42, payload.at, payload.label));
    await seekTo(12.5);
    await user.type(screen.getByRole("textbox", { name: "Marker label" }), "Clutch");
    await user.click(screen.getByRole("button", { name: "Add marker here" }));

    expect(api.sessions.addMarker).toHaveBeenCalledTimes(1);
    expect(api.sessions.addMarker).toHaveBeenCalledWith({
      params: { sessionId: SESSION },
      payload: { at: 12.5, label: "Clutch" },
    });
    const buttons = await within(screen.getByRole("list", { name: "Markers" })).findAllByRole("button");
    expect(buttons.map((b) => b.textContent)).toEqual(["Clutch (0:12)", "Game 1 (1:05)"]);
    expect((screen.getByRole("textbox", { name: "Marker label" }) as HTMLInputElement).value).toBe("");
  });

  it("says so when the marker is refused, and adds nothing", async () => {
    const user = await open();
    api.sessions.addMarker.mockRejectedValue({ _tag: "BadRequest" });
    await user.click(screen.getByRole("button", { name: "Add marker here" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/refused/);
    expect(screen.queryByRole("list", { name: "Markers" })).toBeNull();
  });
});

describe("the clipper", () => {
  const setRange = async (user: ReturnType<typeof userEvent.setup>, from: number, to: number) => {
    await seekTo(from);
    await user.click(screen.getByRole("button", { name: "Set In" }));
    await seekTo(to);
    await user.click(screen.getByRole("button", { name: "Set Out" }));
  };
  const NEW_CLIP = id(50);

  it("shows In, Out and the length", async () => {
    const user = await open();
    expect(screen.getByTestId("clip-length").textContent).toBe("--");
    await setRange(user, 5, 12.25);
    expect(screen.getByRole("button", { name: /^In point/ }).textContent).toBe("0:05.00");
    expect(screen.getByRole("button", { name: /^Out point/ }).textContent).toBe("0:12.25");
    expect(screen.getByTestId("clip-length").textContent).toBe("0:07.25");
  });

  it("sends exactly the layout on screen, then polls until the clip is ready and shows it", async () => {
    const user = await open();
    await setRange(user, 5, 10);

    // Drag Ana's camera 100 px right and 50 px down in a 1000 x 500 frame.
    vi.spyOn(screen.getByTestId("frame"), "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 1000, bottom: 500, width: 1000, height: 500, x: 0, y: 0, toJSON: () => ({}),
    });
    const camA = document.querySelector<HTMLElement>(`[data-cam="${CAM_A}"]`)!;
    fireEvent.pointerDown(camA, { clientX: 40, clientY: 40, pointerId: 1, buttons: 1 });
    fireEvent.pointerMove(camA, { clientX: 140, clientY: 90, pointerId: 1, buttons: 1 });
    fireEvent.pointerUp(camA, { clientX: 140, clientY: 90, pointerId: 1 });
    // Make it wider by its corner: 50 px of a 1000 px frame.
    const corner = camA.querySelector<HTMLElement>("[data-resize]")!;
    fireEvent.pointerDown(corner, { clientX: 300, clientY: 300, pointerId: 1, buttons: 1 });
    fireEvent.pointerMove(camA, { clientX: 350, clientY: 300, pointerId: 1, buttons: 1 });
    fireEvent.pointerUp(camA, { clientX: 350, clientY: 300, pointerId: 1 });

    // Leave Ben's camera and the mic out.
    await user.click(screen.getByRole("checkbox", { name: "Ben cam" }));
    await user.click(screen.getByRole("checkbox", { name: "Ana mic" }));
    await user.type(screen.getByRole("textbox", { name: "Clip title" }), "Nice combo");

    const rendering = clip(NEW_CLIP, { status: "rendering", url: undefined, createdAt: at("2026-11-30T10:00:00Z") });
    api.clips.create.mockResolvedValue(rendering);
    let finish: (done: ClipSummary) => void = () => {};
    api.clips.get
      .mockResolvedValueOnce(rendering)
      .mockReturnValueOnce(new Promise<ClipSummary>((resolve) => (finish = resolve)));
    await user.click(screen.getByRole("button", { name: "Make clip" }));

    expect(api.clips.create).toHaveBeenCalledTimes(1);
    const sent = api.clips.create.mock.calls[0]![0];
    expect(sent.params).toEqual({ sessionId: SESSION });
    expect(sent.payload).toEqual({
      title: "Nice combo",
      start: 5,
      end: 10,
      layout: {
        gameTrackId: GAME,
        cams: [{ trackId: CAM_A, x: expect.closeTo(0.12, 10), y: expect.closeTo(0.12, 10), w: expect.closeTo(0.25, 10) }],
        audioTrackIds: [GAME],
      },
    });
    // What was sent is what the camera's box on screen shows.
    const onScreen = document.querySelector<HTMLElement>(`[data-cam="${CAM_A}"]`)!.style;
    const sentCam = sent.payload.layout.cams[0];
    expect(Number.parseFloat(onScreen.left)).toBeCloseTo(sentCam.x * 100, 8);
    expect(Number.parseFloat(onScreen.top)).toBeCloseTo(sentCam.y * 100, 8);
    expect(Number.parseFloat(onScreen.width)).toBeCloseTo(sentCam.w * 100, 8);

    // While it renders: progress in words, the clip listed as rendering, nothing to play yet.
    await waitFor(() => expect(api.clips.get).toHaveBeenCalledTimes(2));
    expect(api.clips.get).toHaveBeenCalledWith({ params: { clipId: NEW_CLIP } });
    expect(screen.getByText("Rendering your clip… this can take a minute.")).toBeTruthy();
    const row = screen.getByRole("listitem", { name: "Nice combo" });
    expect(within(row).getByText("Rendering…")).toBeTruthy();
    expect(within(row).queryByRole("button", { name: /^Play/ })).toBeNull();

    await act(async () => finish({ ...rendering, status: "ready", url: "https://media.test/clips/new.mp4" }));
    expect(await screen.findByText("Done! Your clip is in the list below.")).toBeTruthy();
    expect(within(row).getByText("Ready")).toBeTruthy();
    expect(within(row).getByRole("link", { name: /^Download/ }).getAttribute("href")).toBe(
      "https://media.test/clips/new.mp4",
    );
    await user.click(within(row).getByRole("button", { name: /^Play/ }));
    expect(within(row).getByLabelText("Clip: Nice combo").getAttribute("src")).toBe("https://media.test/clips/new.mp4");
    // It stopped asking once the clip was ready.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(api.clips.get).toHaveBeenCalledTimes(2);
  });

  it("sends a cameras-only layout when the game video is unticked, with a default title", async () => {
    const user = await open();
    await setRange(user, 75, 80);
    await user.click(screen.getByRole("checkbox", { name: "Game video" }));
    expect(screen.getByTestId("frame").className).toContain("no-game");
    api.clips.create.mockResolvedValue(clip(NEW_CLIP));
    await user.click(screen.getByRole("button", { name: "Make clip" }));

    const { payload } = api.clips.create.mock.calls[0]![0];
    expect(payload.title).toBe("Clip at 1:15");
    expect("gameTrackId" in payload.layout).toBe(false);
    expect(payload.layout.cams.map((cam: { trackId: string }) => cam.trackId)).toEqual([CAM_A, CAM_B]);
    expect(payload.layout.audioTrackIds).toEqual([GAME, MIC]);
  });

  it("shows why a clip failed", async () => {
    const user = await open();
    await setRange(user, 5, 10);
    const rendering = clip(NEW_CLIP, { status: "rendering", url: undefined });
    api.clips.create.mockResolvedValue(rendering);
    api.clips.get.mockResolvedValue({ ...rendering, status: "failed", failure: "the camera track has no video" });
    await user.click(screen.getByRole("button", { name: "Make clip" }));

    expect((await screen.findByRole("alert")).textContent).toBe("The clip failed: the camera track has no video");
    const row = screen.getByRole("listitem", { name: "Nice combo" });
    expect(within(row).getByText("Failed: the camera track has no video")).toBeTruthy();
    expect(within(row).queryByRole("button", { name: /^Play/ })).toBeNull();
    expect(screen.queryByText(/Rendering your clip/)).toBeNull();
  });

  it("shows the reason when the request itself is refused", async () => {
    const user = await open();
    await setRange(user, 5, 10);
    api.clips.create.mockRejectedValue({ _tag: "BadRequest" });
    await user.click(screen.getByRole("button", { name: "Make clip" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/refused/);
    expect(api.clips.get).not.toHaveBeenCalled();
  });

  it("never sends a clip longer than ten minutes", async () => {
    const user = await open();
    await setRange(user, 100, 700.5);
    await user.click(screen.getByRole("button", { name: "Make clip" }));
    expect(screen.getByRole("alert").textContent).toBe("Clips can be at most 10 minutes.");
    expect(api.clips.create).not.toHaveBeenCalled();
  });

  it("cannot be asked for a clip whose Out is not after its In", async () => {
    const user = await open();
    const make = screen.getByRole("button", { name: "Make clip" }) as HTMLButtonElement;
    expect(make.disabled).toBe(true);
    // Out first, then In at a later time: the Out point no longer makes sense and is dropped.
    await seekTo(20);
    await user.click(screen.getByRole("button", { name: "Set Out" }));
    await seekTo(30);
    await user.click(screen.getByRole("button", { name: "Set In" }));
    expect(screen.getByRole("button", { name: /^Out point/ }).textContent).toBe("--");
    expect(make.disabled).toBe(true);
    await user.click(make);
    // In and Out at the very same moment is no clip either.
    await user.click(screen.getByRole("button", { name: "Set Out" }));
    expect(make.disabled).toBe(true);
    await user.click(make);
    expect(api.clips.create).not.toHaveBeenCalled();
  });

  it("keeps following a clip that was already rendering when the page opened", async () => {
    const pending = clip(NEW_CLIP, { status: "rendering", url: undefined });
    api.clips.get.mockResolvedValue({ ...pending, status: "ready", url: "https://media.test/clips/late.mp4" });
    await open(session({ clips: [pending] }));
    const row = screen.getByRole("listitem", { name: "Nice combo" });
    expect(await within(row).findByText("Ready")).toBeTruthy();
    expect(api.clips.get).toHaveBeenCalledWith({ params: { clipId: NEW_CLIP } });
  });

  it("remembers where the cameras were put for the next visit", async () => {
    const user = await open();
    await user.click(screen.getByRole("checkbox", { name: "Ben cam" }));
    const camA = document.querySelector<HTMLElement>(`[data-cam="${CAM_A}"]`)!;
    camA.focus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    const left = camA.style.left;
    expect(left).not.toBe("2%");
    // The arrow keys moved the camera, not the video.
    expect(player(GAME).currentTime).toBe(0);
    cleanup();

    await open();
    expect(document.querySelector<HTMLElement>(`[data-cam="${CAM_A}"]`)!.style.left).toBe(left);
    expect(document.querySelector(`[data-cam="${CAM_B}"]`)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Reset layout" }));
    expect(document.querySelector<HTMLElement>(`[data-cam="${CAM_A}"]`)!.style.left).toBe("2%");
    expect(document.querySelector(`[data-cam="${CAM_B}"]`)).not.toBeNull();
  });
});

describe("the session's clips", () => {
  const OLD = id(60);
  const NEWER = id(61);

  it("lists clips newest first with title, length and status, and jumps to one", async () => {
    const user = await open(
      session({
        clips: [
          clip(OLD, { title: "First", start: 60, end: 75.5 }),
          clip(NEWER, { title: "Second", createdAt: at("2026-11-29T10:00:00Z"), status: "failed", url: undefined, failure: "out of disk" }),
        ],
      }),
    );
    const rows = screen.getAllByRole("listitem").filter((li) => li.closest(".viewer-clip-list"));
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual(["Second", "First"]);
    expect(rows[1]!.textContent).toContain("1:00.00 → 1:15.50 (0:15.50)");
    expect(within(rows[1]!).getByText("Ready")).toBeTruthy();
    expect(within(rows[0]!).getByText("Failed: out of disk")).toBeTruthy();
    expect(within(rows[0]!).queryByRole("link", { name: /^Download/ })).toBeNull();

    await user.click(within(rows[1]!).getByRole("button", { name: /^Jump here/ }));
    expect(player(GAME).currentTime).toBe(60);
  });

  it("says when there are none", async () => {
    await open();
    expect(screen.getByText("No clips yet.")).toBeTruthy();
  });

  it("copies the share link on this origin", async () => {
    const user = await open(session({ clips: [clip(OLD)] }));
    const write = vi.spyOn(navigator.clipboard, "writeText");
    await user.click(screen.getByRole("button", { name: /^Copy link/ }));
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(`${window.location.origin}${paths.sharedClip(OLD)}`);
    expect(await screen.findByRole("button", { name: /^Copied!/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: /^Share page/ }).getAttribute("href")).toBe(paths.sharedClip(OLD));
  });

  it("offers the link to copy by hand when the clipboard is refused", async () => {
    const user = await open(session({ clips: [clip(OLD)] }));
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    const prompt = vi.fn();
    vi.stubGlobal("prompt", prompt);
    await user.click(screen.getByRole("button", { name: /^Copy link/ }));
    await waitFor(() => expect(prompt).toHaveBeenCalledWith("Copy this link:", `${window.location.origin}/c/${OLD}`));
    vi.unstubAllGlobals();
  });

  it("asks the API to change who can open the link, and shows what it answered", async () => {
    const user = await open(session({ clips: [clip(OLD)] }));
    const box = () => screen.getByRole("checkbox", { name: /^Link works without signing in/ }) as HTMLInputElement;
    expect(box().checked).toBe(false);

    api.clips.setVisibility.mockResolvedValueOnce(clip(OLD, { public: true }));
    await user.click(box());
    expect(api.clips.setVisibility).toHaveBeenCalledWith({ params: { clipId: OLD }, payload: { public: true } });
    await waitFor(() => expect(box().checked).toBe(true));

    // The page shows the server's answer, not the click: here the server keeps it public.
    api.clips.setVisibility.mockResolvedValueOnce(clip(OLD, { public: true }));
    await user.click(box());
    expect(api.clips.setVisibility).toHaveBeenLastCalledWith({ params: { clipId: OLD }, payload: { public: false } });
    await waitFor(() => expect(box().disabled).toBe(false));
    expect(box().checked).toBe(true);
  });

  it("leaves the toggle as it was and says so when the change fails", async () => {
    const user = await open(session({ clips: [clip(OLD)] }));
    api.clips.setVisibility.mockRejectedValue({ _tag: "BadRequest" });
    const box = screen.getByRole("checkbox", { name: /^Link works without signing in/ }) as HTMLInputElement;
    await user.click(box);
    expect((await screen.findByRole("alert")).textContent).toMatch(/refused/);
    expect(box.checked).toBe(false);
  });
});

const setRangeWith = async (user: ReturnType<typeof userEvent.setup>, from: number, to: number) => {
  await seekTo(from);
  await user.click(screen.getByRole("button", { name: "Set In" }));
  await seekTo(to);
  await user.click(screen.getByRole("button", { name: "Set Out" }));
};

const frameOf1000By500 = () =>
  vi.spyOn(screen.getByTestId("frame"), "getBoundingClientRect").mockReturnValue({
    left: 0, top: 0, right: 1000, bottom: 500, width: 1000, height: 500, x: 0, y: 0, toJSON: () => ({}),
  });

describe("videos whose links expired", () => {
  const withFreshLinks = (): SessionDetail => {
    const old = session();
    return {
      ...old,
      tracks: old.tracks.map((t) => (t.previewUrl === undefined ? t : { ...t, previewUrl: `${t.previewUrl}?fresh` })),
    };
  };
  /** What the browser does when a video's link stops working: the element reports an error. */
  const fail = (...trackIds: string[]) =>
    act(async () => {
      for (const trackId of trackIds) {
        player(trackId).emit("error");
        fireEvent.error(document.querySelector(`video[data-track-id="${trackId}"]`)!);
      }
    });

  it("fetches the session again and carries on at the same time, with In, Out, the title and the layout kept", async () => {
    const user = await open();
    await setRangeWith(user, 100, 110);
    await user.type(screen.getByRole("textbox", { name: "Clip title" }), "Keep me");
    const camA = () => document.querySelector<HTMLElement>(`[data-cam="${CAM_A}"]`)!;
    camA().focus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    const left = camA().style.left;
    await seekTo(120);
    await user.click(screen.getByRole("button", { name: "▶ Play" }));
    await act(() => player(GAME).advance(3));

    const old = player(GAME);
    api.sessions.get.mockResolvedValue(withFreshLinks());
    // Every link expires together; one fetch serves them all.
    await fail(GAME, CAM_A);
    await waitFor(() => expect(player(GAME)).not.toBe(old));
    expect(api.sessions.get).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText("Game video: Switch").getAttribute("src")).toBe(`https://media.test/${GAME}.mp4?fresh`);

    // Same place, still playing, cameras with it.
    expect(player(GAME).currentTime).toBe(123);
    expect(player(GAME).isPaused).toBe(false);
    await waitFor(() => expect(player(CAM_A).currentTime).toBe(122.5));
    // Nothing the user set was lost.
    expect(screen.getByRole("button", { name: /^In point/ }).textContent).toBe("1:40.00");
    expect(screen.getByRole("button", { name: /^Out point/ }).textContent).toBe("1:50.00");
    expect((screen.getByRole("textbox", { name: "Clip title" }) as HTMLInputElement).value).toBe("Keep me");
    expect(camA().style.left).toBe(left);
    expect(screen.queryByText(/could not be loaded/)).toBeNull();
  });

  it("says so, with a way to retry, when the fresh links fail too", async () => {
    const user = await open();
    await seekTo(50);
    await fail(GAME);
    await waitFor(() => expect(api.sessions.get).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(player(GAME).currentTime).toBe(50));

    // Straight after fresh links: this is not an expiry, and fetching again would loop.
    await fail(GAME);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/The video could not be loaded/);
    expect(api.sessions.get).toHaveBeenCalledTimes(2);

    await user.click(within(alert).getByRole("button", { name: /^Try again/ }));
    await waitFor(() => expect(api.sessions.get).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByText(/could not be loaded/)).toBeNull());
    expect(player(GAME).currentTime).toBe(50);
  });

  it("says so when the session cannot be fetched again", async () => {
    await open();
    api.sessions.get.mockRejectedValue(new Error("Failed to fetch"));
    await fail(GAME);
    expect((await screen.findByRole("alert")).textContent).toMatch(/Could not get fresh video links. Failed to fetch/);
    // The page is still there.
    expect(screen.getByRole("button", { name: "Make clip" })).toBeTruthy();
  });
});

describe("a clip's links", () => {
  const OLD = id(60);
  const HOUR_AGO = 46 * 60 * 1000;
  let now: ReturnType<typeof vi.spyOn> | undefined;
  /** Let time pass without waiting for it. */
  const later = (ms: number) => {
    const then = Date.now() + ms;
    now = vi.spyOn(Date, "now").mockReturnValue(then);
  };
  afterEach(() => now?.mockRestore());

  it("plays straight away while the link is new", async () => {
    const user = await open(session({ clips: [clip(OLD)] }));
    await user.click(screen.getByRole("button", { name: /^Play/ }));
    expect(screen.getByLabelText("Clip: Nice combo").getAttribute("src")).toBe(`https://media.test/clips/${OLD}.mp4`);
    expect(api.clips.get).not.toHaveBeenCalled();
  });

  it("gets a fresh link before playing a clip whose link is old", async () => {
    const user = await open(session({ clips: [clip(OLD)] }));
    later(HOUR_AGO);
    api.clips.get.mockResolvedValue(clip(OLD, { url: "https://media.test/clips/fresh.mp4" }));
    await user.click(screen.getByRole("button", { name: /^Play/ }));
    expect((await screen.findByLabelText("Clip: Nice combo")).getAttribute("src")).toBe("https://media.test/clips/fresh.mp4");
    expect(api.clips.get).toHaveBeenCalledExactlyOnceWith({ params: { clipId: OLD } });
  });

  it("gets a fresh link before downloading through an old one", async () => {
    const user = await open(session({ clips: [clip(OLD, { downloadUrl: "https://media.test/dl/old" })] }));
    // What the browser would have followed: clicks that nobody cancelled, and where they led.
    const followed: string[] = [];
    const record = (event: MouseEvent) => {
      const link = (event.target as Element).closest("a");
      if (link?.hasAttribute("download") && !event.defaultPrevented) followed.push(link.href);
      event.preventDefault();
    };
    document.addEventListener("click", record);
    try {
      const link = screen.getByRole("link", { name: /^Download/ });
      await user.click(link);
      expect(followed).toEqual(["https://media.test/dl/old"]);
      expect(api.clips.get).not.toHaveBeenCalled();

      later(HOUR_AGO);
      api.clips.get.mockResolvedValue(clip(OLD, { downloadUrl: "https://media.test/dl/fresh" }));
      await user.click(link);
      await waitFor(() => expect(followed).toEqual(["https://media.test/dl/old", "https://media.test/dl/fresh"]));
      expect(api.clips.get).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("click", record);
    }
  });

  it("gets a fresh link once when the clip's video fails, and says so if that fails as well", async () => {
    const user = await open(session({ clips: [clip(OLD)] }));
    await user.click(screen.getByRole("button", { name: /^Play/ }));
    api.clips.get.mockResolvedValue(clip(OLD, { url: "https://media.test/clips/fresh.mp4" }));
    fireEvent.error(screen.getByLabelText("Clip: Nice combo"));
    await waitFor(() =>
      expect(screen.getByLabelText("Clip: Nice combo").getAttribute("src")).toBe("https://media.test/clips/fresh.mp4"),
    );

    fireEvent.error(screen.getByLabelText("Clip: Nice combo"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/could not be played/);
    expect(api.clips.get).toHaveBeenCalledTimes(1);
    await user.click(within(alert).getByRole("button", { name: /^Try again/ }));
    expect(await screen.findByLabelText("Clip: Nice combo")).toBeTruthy();
    expect(api.clips.get).toHaveBeenCalledTimes(2);
  });

  it("takes a clip out of the list when asking for a fresh link shows it was deleted", async () => {
    const user = await open(session({ clips: [clip(OLD)] }));
    later(HOUR_AGO);
    api.clips.get.mockRejectedValue(new NotFound());
    await user.click(screen.getByRole("button", { name: /^Play/ }));
    await waitFor(() => expect(screen.queryByRole("listitem", { name: "Nice combo" })).toBeNull());
    expect(screen.getByText(/"Nice combo" was deleted/)).toBeTruthy();
  });
});

describe("dragging cameras", () => {
  const boxes = () => [...screen.getByTestId("frame").querySelectorAll<HTMLElement>("[data-cam]")];

  it("brings a grabbed camera to the front without moving its element, and clips in that order", async () => {
    const user = await open();
    frameOf1000By500();
    const [camA, camB] = boxes();
    expect([camA!.dataset.cam, camB!.dataset.cam]).toEqual([CAM_A, CAM_B]);
    // Ben's camera starts on top.
    expect(Number(camB!.style.zIndex)).toBeGreaterThan(Number(camA!.style.zIndex));

    fireEvent.pointerDown(camA!, { clientX: 40, clientY: 40, pointerId: 1, buttons: 1 });
    // The very same elements in the very same order: a moved element loses the pointer.
    expect(boxes()).toEqual([camA, camB]);
    expect(Number(camA!.style.zIndex)).toBeGreaterThan(Number(camB!.style.zIndex));
    fireEvent.pointerMove(camA!, { clientX: 140, clientY: 90, pointerId: 1, buttons: 1 });
    fireEvent.pointerUp(camA!, { clientX: 140, clientY: 90, pointerId: 1 });
    expect(Number.parseFloat(camA!.style.left)).toBeCloseTo(12, 8);

    await setRangeWith(user, 5, 10);
    api.clips.create.mockResolvedValue(clip(id(50)));
    await user.click(screen.getByRole("button", { name: "Make clip" }));
    // Drawing order: the last is on top, as on screen.
    const { cams } = api.clips.create.mock.calls[0]![0].payload.layout;
    expect(cams.map((cam: { trackId: string }) => cam.trackId)).toEqual([CAM_B, CAM_A]);
  });

  it("lets go when the pointer moves with no button held", async () => {
    await open();
    frameOf1000By500();
    const camA = boxes()[0]!;
    fireEvent.pointerDown(camA, { clientX: 40, clientY: 40, pointerId: 1, buttons: 1 });
    fireEvent.pointerMove(camA, { clientX: 140, clientY: 90, pointerId: 1, buttons: 1 });
    const left = camA.style.left;
    expect(camA.classList.contains("dragging")).toBe(true);
    // The button was released somewhere the page did not see.
    fireEvent.pointerMove(camA, { clientX: 400, clientY: 300, pointerId: 1, buttons: 0 });
    expect(camA.style.left).toBe(left);
    expect(camA.classList.contains("dragging")).toBe(false);
    fireEvent.pointerMove(camA, { clientX: 500, clientY: 300, pointerId: 1, buttons: 1 });
    expect(camA.style.left).toBe(left);
  });
});

describe("following a rendering clip", () => {
  const PENDING = id(70);
  const OTHER = id(71);
  const pending = clip(PENDING, { title: "Slow one", status: "rendering", url: undefined });

  it("takes a clip that was deleted meanwhile out of the list and says so", async () => {
    api.clips.get.mockRejectedValue(new NotFound());
    await open(session({ clips: [pending] }));
    await waitFor(() => expect(screen.queryByRole("listitem", { name: "Slow one" })).toBeNull());
    expect(screen.getByText('"Slow one" was deleted, so it is no longer in the list.')).toBeTruthy();
    // Not treated as a blip to ride out.
    expect(api.clips.get).toHaveBeenCalledTimes(1);
  });

  it("stops asking after the time limit, says it is taking long, and checks again when asked", async () => {
    api.clips.get.mockResolvedValue(pending);
    const user = await open(session({ clips: [pending] }), { pollLimitMs: 30 });
    const row = screen.getByRole("listitem", { name: "Slow one" });
    expect(await within(row).findByText(/taking unusually long/)).toBeTruthy();
    const asked = api.clips.get.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(api.clips.get).toHaveBeenCalledTimes(asked);

    api.clips.get.mockResolvedValue({ ...pending, status: "ready", url: "https://media.test/clips/slow.mp4" });
    await user.click(within(row).getByRole("button", { name: /^Check again/ }));
    expect(await within(row).findByText("Ready")).toBeTruthy();
    expect(within(row).queryByText(/taking unusually long/)).toBeNull();
  });

  it("does not let a late answer undo a change made after the question was sent", async () => {
    let answer: (clip: ClipSummary) => void = () => {};
    api.clips.get
      .mockReturnValueOnce(new Promise<ClipSummary>((resolve) => (answer = resolve)))
      .mockResolvedValue({ ...pending, status: "ready", public: true, url: "https://media.test/clips/slow.mp4" });
    const user = await open(session({ clips: [pending] }));
    const row = screen.getByRole("listitem", { name: "Slow one" });
    const box = within(row).getByRole("checkbox", { name: /^Link works without signing in/ }) as HTMLInputElement;
    await waitFor(() => expect(api.clips.get).toHaveBeenCalledTimes(1));

    api.clips.setVisibility.mockResolvedValue({ ...pending, public: true });
    await user.click(box);
    await waitFor(() => expect(box.checked).toBe(true));

    // The answer to the question asked before the change: it still says "not public".
    await act(async () => answer({ ...pending, status: "ready", public: false, url: "https://media.test/clips/slow.mp4" }));
    expect(await within(row).findByText("Ready")).toBeTruthy();
    expect(box.checked).toBe(true);
    expect(api.clips.get).toHaveBeenCalledTimes(2);
  });

  it("asks once per clip under StrictMode's double mount, also after the list changes", async () => {
    // Never answered: every poll that is running asks exactly once and then waits.
    api.clips.get.mockReturnValue(new Promise<ClipSummary>(() => {}));
    const detail = session({ clips: [pending, clip(OTHER, { title: "Other", createdAt: at("2026-11-27T10:00:00Z") })] });
    api.sessions.get.mockResolvedValue(detail);
    const user = userEvent.setup();
    render(
      <StrictMode>
        <SessionView sessionId={detail.id} deps={testDeps()} />
      </StrictMode>,
    );
    await screen.findByRole("listitem", { name: "Slow one" });
    await waitFor(() => expect(api.clips.get).toHaveBeenCalledTimes(1));

    // Any change to the list makes the page look again at which clips need following.
    api.clips.setVisibility.mockResolvedValue(clip(OTHER, { title: "Other", public: true }));
    const other = screen.getByRole("listitem", { name: "Other" });
    await user.click(within(other).getByRole("checkbox", { name: /^Link works without signing in/ }));
    await waitFor(() => expect(within(other).getByRole<HTMLInputElement>("checkbox").checked).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(api.clips.get).toHaveBeenCalledTimes(1);
  });
});

describe("an ended sign-in", () => {
  let expired: ReturnType<typeof vi.fn<() => void>>;
  let stop: () => void;
  beforeEach(() => {
    expired = vi.fn<() => void>();
    stop = onSignInExpired(expired);
  });
  afterEach(() => stop());

  it("is reported to the shell when the session cannot be loaded for it", async () => {
    api.sessions.get.mockRejectedValue(new Unauthorized());
    render(<SessionPage sessionId={SESSION} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/signed out/);
    expect(expired).toHaveBeenCalled();
  });

  it("is reported from the page's own actions and from its polls", async () => {
    const pending = clip(id(72), { status: "rendering", url: undefined });
    api.clips.get.mockRejectedValue(new Unauthorized());
    const user = await open(session({ clips: [pending, clip(id(73), { title: "Ready one" })] }));
    // The poll: reported, and not asked again and again.
    await waitFor(() => expect(expired).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(api.clips.get).toHaveBeenCalledTimes(1);

    api.sessions.addMarker.mockRejectedValue(new Unauthorized());
    await user.click(screen.getByRole("button", { name: "Add marker here" }));
    await waitFor(() => expect(expired).toHaveBeenCalledTimes(2));

    api.clips.setVisibility.mockRejectedValue(new Unauthorized());
    const ready = screen.getByRole("listitem", { name: "Ready one" });
    await user.click(within(ready).getByRole("checkbox", { name: /^Link works without signing in/ }));
    await waitFor(() => expect(expired).toHaveBeenCalledTimes(3));

    await setRangeWith(user, 5, 10);
    api.clips.create.mockRejectedValue(new Unauthorized());
    await user.click(screen.getByRole("button", { name: "Make clip" }));
    await waitFor(() => expect(expired).toHaveBeenCalledTimes(4));
  });

  it("is not reported for other failures", async () => {
    api.sessions.get.mockRejectedValue(new NotFound());
    render(<SessionPage sessionId={SESSION} />);
    await screen.findByRole("heading", { name: "Session not found" });
    expect(expired).not.toHaveBeenCalled();
  });
});

describe("a session with no game video to show", () => {
  const GAME_SOUND = id(12);
  const camerasOnly = () =>
    session({
      tracks: [
        // The game feed's sound, recorded as a track of its own: no picture.
        track(GAME_SOUND, "game", "Switch", { hasAudio: true, previewUrl: undefined, width: undefined, height: undefined }),
        track(CAM_A, "camera", "Ana"),
        track(CAM_B, "camera", "Ben", { offset: 600 }),
        track(MIC, "mic", "Ana mic", { hasAudio: true }),
      ],
    });

  it("shows the cameras on a plain stage, plays them, and cuts cameras-only clips", async () => {
    const user = await open(camerasOnly());
    expect(screen.queryByLabelText(/^Game video/)).toBeNull();
    expect(document.querySelectorAll("[data-cam]")).toHaveLength(2);
    expect(screen.getByText(/no game video to show/)).toBeTruthy();
    // Nothing to pick or untick where there is no game picture.
    expect(screen.queryByRole("combobox", { name: /Game view/ })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Game video" })).toBeNull();
    // The game's sound is still on offer for the mix.
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Switch audio" }).checked).toBe(true);

    // The timeline works without a game video to lead it.
    await user.click(screen.getByRole("button", { name: "Forward 5 seconds" }));
    expect(screen.getByTestId("now").textContent).toBe("0:05.00 / 1:00:00");
    expect(player(CAM_A).currentTime).toBe(5);
    // Ben joined ten minutes in: a large offset, so no picture yet.
    expect(player(CAM_B).visible).toBe(false);
    await user.click(screen.getByRole("button", { name: "▶ Play" }));
    expect(player(CAM_A).isPaused).toBe(false);
    expect(screen.getByRole("button", { name: "❚❚ Pause" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "❚❚ Pause" }));
    expect(player(CAM_A).isPaused).toBe(true);

    await user.click(screen.getByRole("button", { name: "Set In" }));
    await user.click(screen.getByRole("button", { name: "Forward 5 seconds" }));
    await user.click(screen.getByRole("button", { name: "Set Out" }));
    api.clips.create.mockResolvedValue(clip(id(50)));
    await user.click(screen.getByRole("button", { name: "Make clip" }));
    const { layout } = api.clips.create.mock.calls[0]![0].payload;
    expect("gameTrackId" in layout).toBe(false);
    expect(layout.cams.map((cam: { trackId: string }) => cam.trackId)).toEqual([CAM_A, CAM_B]);
    expect(layout.audioTrackIds).toEqual([GAME_SOUND, MIC]);
    expect(screen.getByRole("heading", { name: "Clips from this session" })).toBeTruthy();
  });

  it("does not offer a game feed's sound-only track as a game view", async () => {
    await open(
      session({
        tracks: [
          track(GAME, "game", "Switch", { fps: 60 }),
          track(GAME_SOUND, "game", "Switch sound", { hasAudio: true, previewUrl: undefined, width: undefined, height: undefined }),
          track(CAM_A, "camera", "Ana"),
        ],
      }),
    );
    // One game picture, so no picker; the sound is among the audio choices.
    expect(screen.queryByRole("combobox", { name: /Game view/ })).toBeNull();
    expect(document.querySelectorAll("video")).toHaveLength(2);
    expect(screen.getByRole("checkbox", { name: "Switch sound audio" })).toBeTruthy();
  });

  it("shows a camera that joined late only from its own start, far into the session", async () => {
    await open(session({ tracks: [track(GAME, "game", "Switch"), track(CAM_A, "camera", "Ana", { offset: 1200 })] }));
    expect(player(CAM_A).visible).toBe(false);
    await seekTo(1199);
    expect(player(CAM_A).visible).toBe(false);
    await seekTo(1230);
    expect(player(CAM_A).visible).toBe(true);
    expect(player(CAM_A).currentTime).toBe(30);
  });
});

describe("the timeline", () => {
  const timeline = () => {
    const bar = screen.getByTestId("timeline");
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 1000, bottom: 10, width: 1000, height: 10, x: 0, y: 0, toJSON: () => ({}),
    });
    return bar;
  };

  it("keeps playing after a plain click, and holds still while the pointer is down", async () => {
    const user = await open();
    await seekTo(10);
    await user.click(screen.getByRole("button", { name: "▶ Play" }));
    const bar = timeline();
    fireEvent.pointerDown(bar, { clientX: 500, clientY: 5, pointerId: 1, buttons: 1 });
    expect(player(GAME).currentTime).toBe(1800);
    expect(player(GAME).isPaused).toBe(true);
    fireEvent.pointerUp(bar, { clientX: 500, clientY: 5, pointerId: 1 });
    expect(player(GAME).isPaused).toBe(false);
  });

  it("stays paused after a click when it was paused", async () => {
    await open();
    const bar = timeline();
    fireEvent.pointerDown(bar, { clientX: 250, clientY: 5, pointerId: 1, buttons: 1 });
    fireEvent.pointerUp(bar, { clientX: 250, clientY: 5, pointerId: 1 });
    expect(player(GAME).currentTime).toBe(900);
    expect(player(GAME).isPaused).toBe(true);
  });

  it("does not stop a later play at an old Out point", async () => {
    const user = await open();
    await setRangeWith(user, 10, 12);
    await user.click(screen.getByRole("button", { name: "▶ Play In→Out" }));
    expect(player(GAME).isPaused).toBe(false);
    // Stopped by hand before Out, then played on from somewhere else.
    await user.click(screen.getByRole("button", { name: "Back 1 second" }));
    await user.click(screen.getByRole("button", { name: "▶ Play" }));
    await act(() => player(GAME).advance(30));
    expect(player(GAME).isPaused).toBe(false);
  });
});

describe("matches", () => {
  const MATCH_1 = id(80);
  const MATCH_2 = id(81);
  const withMatches = () =>
    session({
      matches: [
        { id: MATCH_1, sessionId: SESSION, startedAt: 600, endedAt: 900, mode: "Stock" },
        { id: MATCH_2, sessionId: SESSION, startedAt: 2700 },
      ],
    });

  it("lists each match with its start, length and mode, and jumps to its start", async () => {
    const user = await open(withMatches());
    const list = within(screen.getByRole("list", { name: "Matches" }));
    expect(list.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Match 1 · Stock · 10:00 · 5:00",
      "Match 2 · 45:00 · in progress",
    ]);
    await user.click(list.getByRole("button", { name: /^Match 2/ }));
    expect(player(GAME).currentTime).toBe(2700);
    await user.click(list.getByRole("button", { name: /^Match 1/ }));
    expect(player(GAME).currentTime).toBe(600);
  });

  it("marks them on the timeline as spans; one still in progress runs to the end", async () => {
    await open(withMatches());
    const spans = screen.getAllByTestId("timeline-match").map((span) => ({
      left: Number.parseFloat(span.style.left),
      width: Number.parseFloat(span.style.width),
    }));
    expect(spans[0]!.left).toBeCloseTo((600 / 3600) * 100, 3);
    expect(spans[0]!.width).toBeCloseTo((300 / 3600) * 100, 3);
    expect(spans[1]!.left).toBeCloseTo(75, 3);
    expect(spans[1]!.width).toBeCloseTo(25, 3);
  });

  it("shows no matches section for a session without any", async () => {
    await open();
    expect(screen.queryByRole("heading", { name: "Matches" })).toBeNull();
    expect(screen.queryAllByTestId("timeline-match")).toHaveLength(0);
  });
});

describe("the real player over a video element", () => {
  it("passes on the element's events until told to stop, and hides the picture without unloading it", async () => {
    const { domPlayer } = await import("../src/features/viewer/player.ts");
    const video = document.createElement("video");
    const real = domPlayer(video);
    const seen: string[] = [];
    const stop = real.on((event) => seen.push(event));
    for (const name of ["play", "seeked", "timeupdate", "ratechange", "volumechange"]) video.dispatchEvent(new Event(name));
    expect(seen).toEqual(["play", "seeked", "timeupdate", "ratechange"]);
    stop();
    video.dispatchEvent(new Event("pause"));
    expect(seen).toHaveLength(4);

    real.show(false);
    expect(video.style.visibility).toBe("hidden");
    real.show(true);
    expect(video.style.visibility).toBe("visible");
    // A video that has not loaded has no length yet.
    expect(real.duration()).toBeUndefined();
    expect(real.paused()).toBe(true);
  });
});

const marker = (n: number, time: number, label: string): Marker => ({ markerId: id(n), at: time, label, source: "user" });
/** The layout the core suggests for a session, worked out apart from the page. */
const suggestedFor = (detail: SessionDetail, presetId?: "side-by-side" | "picture-in-picture") =>
  highlightSuggestions({
    duration: detail.duration ?? 0,
    tracks: detail.tracks,
    markers: detail.markers,
    ...(presetId ? { presetId } : {}),
  });
const suggestionRows = () => within(screen.getByRole("list", { name: "Suggested clips" })).getAllByRole("listitem");
const clipRows = () => screen.getByRole("heading", { name: "Clips from this session" }).parentElement!;

describe("suggested clips", () => {
  const NEW_CLIP = id(50);
  const twoMarkers = () => session({ markers: [marker(41, 761, "Clip that!"), marker(40, 65, "Game 1")] });

  it("suggests a clip around each marker, in time order", async () => {
    await open(twoMarkers());
    const rows = suggestionRows();
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText("Game 1 · 1:05 · 0:57 to 1:08")).toBeTruthy();
    expect(within(rows[1]!).getByText("Clip that! · 12:41 · 12:33 to 12:44")).toBeTruthy();
    // The marker list is still there.
    expect(within(screen.getByRole("list", { name: "Markers" })).getAllByRole("button")).toHaveLength(2);
    // One game feed: one layout, so nothing to choose.
    expect(screen.queryByRole("combobox", { name: "Layout for suggested clips" })).toBeNull();
  });

  it("makes the clip in one click with exactly the suggestion's range and layout, then shows it as made", async () => {
    const detail = twoMarkers();
    const user = await open(detail);
    // Whatever the clipper is set to plays no part.
    await user.click(screen.getByRole("checkbox", { name: "Ben cam" }));
    await user.click(screen.getByRole("checkbox", { name: "Ana mic" }));

    const rendering = clip(NEW_CLIP, {
      title: "Clip that! at 12:41",
      start: 753,
      end: 764,
      status: "rendering",
      url: undefined,
      createdAt: at("2026-11-30T10:00:00Z"),
    });
    api.clips.create.mockResolvedValue(rendering);
    api.clips.get.mockResolvedValue({ ...rendering, status: "ready", url: "https://media.test/clips/new.mp4" });
    await user.click(within(suggestionRows()[1]!).getByRole("button", { name: /^Make clip/ }));

    expect(api.clips.create).toHaveBeenCalledTimes(1);
    const sent = api.clips.create.mock.calls[0]![0];
    expect(sent.params).toEqual({ sessionId: SESSION });
    const expected = suggestedFor(detail)[1]!;
    expect(sent.payload).toEqual({ title: "Clip that! at 12:41", start: 753, end: 764, layout: expected.layout });
    // Spelled out, so this does not only compare the core with itself.
    expect(sent.payload.layout.gameTrackId).toBe(GAME);
    expect(sent.payload.layout.cams.map((cam: { trackId: string }) => cam.trackId)).toEqual([CAM_A, CAM_B]);
    expect(sent.payload.layout.audioTrackIds).toEqual([GAME, MIC]);

    // It is in the clip list and renders like any other.
    const listed = await within(clipRows()).findByRole("listitem", { name: "Clip that! at 12:41" });
    expect(await within(listed).findByText("Ready")).toBeTruthy();
    // The suggestion says so, links to the clip, and is not offered again.
    const row = suggestionRows()[1]!;
    expect(within(row).getByText(/Clip made/)).toBeTruthy();
    expect(within(row).getByRole("link", { name: "Clip that! at 12:41" }).getAttribute("href")).toBe(paths.sharedClip(NEW_CLIP));
    expect(within(row).queryByRole("button", { name: /^Make clip/ })).toBeNull();
    // The other one is untouched.
    expect(within(suggestionRows()[0]!).getByRole("button", { name: /^Make clip/ })).toBeTruthy();
    expect(within(suggestionRows()[0]!).queryByText(/Clip made/)).toBeNull();
  });

  it("knows on a fresh page which suggestions were already made, from the session's clips", async () => {
    await open({
      ...twoMarkers(),
      clips: [
        // The server's numbers, a few hundredths off the suggestion's.
        clip(NEW_CLIP, { title: "That one", start: 753.04, end: 763.95 }),
        // Near the other suggestion, but not it.
        clip(id(51), { title: "By hand", start: 57.5, end: 68 }),
      ],
    });
    const [first, second] = suggestionRows();
    expect(within(second!).getByRole("link", { name: "That one" })).toBeTruthy();
    expect(within(second!).queryByRole("button", { name: /^Make clip/ })).toBeNull();
    expect(within(first!).queryByText(/Clip made/)).toBeNull();
    expect(within(first!).getByRole("button", { name: /^Make clip/ })).toBeTruthy();
  });

  it("offers a suggestion again when its clip failed", async () => {
    await open({ ...twoMarkers(), clips: [clip(NEW_CLIP, { start: 753, end: 764, status: "failed", url: undefined })] });
    expect(within(suggestionRows()[1]!).getByRole("button", { name: /^Make clip/ })).toBeTruthy();
  });

  it("shows an error on the suggestion when making it fails, and leaves it offered", async () => {
    const user = await open(twoMarkers());
    api.clips.create.mockRejectedValue(new Error("Failed to fetch"));
    await user.click(within(suggestionRows()[0]!).getByRole("button", { name: /^Make clip/ }));

    const row = suggestionRows()[0]!;
    expect((await within(row).findByRole("alert")).textContent).toBe("Could not make this clip. Failed to fetch");
    const button = within(row).getByRole<HTMLButtonElement>("button", { name: /^Make clip/ });
    expect(button.disabled).toBe(false);
    expect(within(row).queryByText(/Clip made/)).toBeNull();
    // Nothing was added, and the other suggestion shows no error.
    expect(within(suggestionRows()[1]!).queryByRole("alert")).toBeNull();
    expect(screen.getByText("No clips yet.")).toBeTruthy();

    // Trying again works, and the error goes.
    api.clips.create.mockResolvedValue(clip(NEW_CLIP, { title: "Game 1 at 1:05", start: 57, end: 68 }));
    await user.click(button);
    expect(await within(suggestionRows()[0]!).findByText(/Clip made/)).toBeTruthy();
    expect(within(suggestionRows()[0]!).queryByRole("alert")).toBeNull();
  });

  it("puts a suggestion's range and layout in the clipper to edit", async () => {
    const detail = twoMarkers();
    const user = await open(detail);
    await user.click(screen.getByRole("checkbox", { name: "Ana mic" }));
    await user.click(screen.getByRole("checkbox", { name: "Ben cam" }));
    await user.click(within(suggestionRows()[1]!).getByRole("button", { name: /^Edit/ }));

    expect(api.clips.create).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /^In point/ }).textContent).toBe("12:33.00");
    expect(screen.getByRole("button", { name: /^Out point/ }).textContent).toBe("12:44.00");
    expect(screen.getByTestId("clip-length").textContent).toBe("0:11.00");
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Clip title" }).value).toBe("Clip that! at 12:41");
    // The stage shows the suggestion's layout: the cameras in a row along the bottom, sound all on.
    const expected = suggestedFor(detail)[1]!.layout;
    for (const cam of expected.cams) {
      const box = document.querySelector<HTMLElement>(`[data-cam="${cam.trackId}"]`)!;
      // To three places: the page's styles do not keep every digit of a third.
      expect(Number.parseFloat(box.style.left)).toBeCloseTo(cam.x * 100, 3);
      expect(Number.parseFloat(box.style.top)).toBeCloseTo(cam.y * 100, 3);
      expect(Number.parseFloat(box.style.width)).toBeCloseTo(cam.w * 100, 3);
    }
    expect(Number.parseFloat(document.querySelector<HTMLElement>(`[data-cam="${CAM_A}"]`)!.style.left)).toBeCloseTo(1.5, 8);
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Ana mic" }).checked).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Ben cam" }).checked).toBe(true);
    // The page is at the start of it.
    expect(player(GAME).currentTime).toBe(753);

    // It can be adjusted before it is made: without Ben's camera, say.
    await user.click(screen.getByRole("checkbox", { name: "Ben cam" }));
    api.clips.create.mockResolvedValue(clip(NEW_CLIP, { start: 753, end: 764 }));
    await user.click(screen.getByRole("button", { name: "Make clip" }));
    expect(api.clips.create.mock.calls[0]![0].payload).toEqual({
      title: "Clip that! at 12:41",
      start: 753,
      end: 764,
      layout: { ...expected, cams: expected.cams.filter((cam) => cam.trackId !== CAM_B) },
    });
  });

  it("previews a suggestion: seeks to its start, plays, and stops at its end", async () => {
    const user = await open(twoMarkers());
    await user.click(within(suggestionRows()[1]!).getByRole("button", { name: /^Preview/ }));
    expect(player(GAME).currentTime).toBe(753);
    expect(player(GAME).isPaused).toBe(false);
    expect(player(CAM_A).currentTime).toBe(752.5);
    await act(() => player(GAME).advance(10));
    expect(player(GAME).isPaused).toBe(false);
    await act(() => player(GAME).advance(1));
    expect(player(GAME).isPaused).toBe(true);
    // Nothing was put in the clipper.
    expect(screen.getByTestId("clip-length").textContent).toBe("--");
  });

  it("says where suggestions come from when there are no markers, and suggests a new marker at once", async () => {
    const user = await open();
    expect(screen.getByRole("heading", { name: "Suggested clips" })).toBeTruthy();
    expect(screen.getByText(/Suggestions come from “Clip that!” during the night and from markers added here/)).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Suggested clips" })).toBeNull();

    api.sessions.addMarker.mockImplementation(async ({ payload }) => marker(42, payload.at, payload.label));
    await seekTo(100);
    await user.type(screen.getByRole("textbox", { name: "Marker label" }), "Clutch");
    await user.click(screen.getByRole("button", { name: "Add marker here" }));
    const list = await screen.findByRole("list", { name: "Suggested clips" });
    expect(within(list).getByText("Clutch · 1:40 · 1:32 to 1:43")).toBeTruthy();
    expect(screen.queryByText(/Suggestions come from/)).toBeNull();
  });
});

describe("layouts", () => {
  const NEW_CLIP = id(50);
  const twoFeeds = (more: Partial<SessionDetail> = {}) =>
    session({
      tracks: [
        track(GAME, "game", "Switch", { hasAudio: true, fps: 60 }),
        track(GAME_2, "game", "Ben's POV", { hasAudio: true }),
        track(CAM_A, "camera", "Ana"),
        track(MIC, "mic", "Ana mic", { hasAudio: true }),
      ],
      ...more,
    });
  const layoutButtons = () => within(screen.getByRole("group", { name: "Layout" })).getAllByRole("button");
  const gameBoxes = () => [...screen.getByTestId("frame").querySelectorAll<HTMLElement>('[data-cam][data-kind="game"]')];
  /** In from where the page is to five seconds on, by the buttons (a layout may have no game video to seek). */
  const fiveSeconds = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole("button", { name: "Set In" }));
    await user.click(screen.getByRole("button", { name: "Forward 5 seconds" }));
    await user.click(screen.getByRole("button", { name: "Set Out" }));
  };
  const sentLayout = async (user: ReturnType<typeof userEvent.setup>) => {
    api.clips.create.mockResolvedValue(clip(NEW_CLIP));
    await user.click(screen.getByRole("button", { name: "Make clip" }));
    expect(api.clips.create).toHaveBeenCalledTimes(1);
    return api.clips.create.mock.calls[0]![0].payload.layout;
  };

  it("has no layout picker for a session with one game feed", async () => {
    await open();
    expect(screen.queryByRole("group", { name: "Layout" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /as a box/ })).toBeNull();
  });

  it("offers all three layouts for a session with two game feeds, and opens as it always did", async () => {
    await open(twoFeeds());
    expect(layoutButtons().map((button) => button.textContent)).toEqual([
      "Game and cameras",
      "Side by side",
      "Picture in picture",
    ]);
    expect(layoutButtons().map((button) => button.getAttribute("aria-pressed"))).toEqual(["false", "false", "false"]);
    expect(screen.getByLabelText("Game video: Switch")).toBeTruthy();
    expect(gameBoxes()).toHaveLength(0);
    expect(document.querySelectorAll("video")).toHaveLength(2);
  });

  it("draws side by side as two game boxes with no main picture, keeps playing, and sends both feeds as boxes", async () => {
    const user = await open(twoFeeds());
    await seekTo(100);
    await user.click(screen.getByRole("button", { name: "▶ Play" }));
    await user.click(screen.getByRole("button", { name: "Side by side" }));

    expect(screen.queryByLabelText(/^Game video:/)).toBeNull();
    expect(screen.getByTestId("frame").className).toContain("no-game");
    expect(gameBoxes().map((box) => box.dataset.cam)).toEqual([GAME, GAME_2]);
    expect(gameBoxes()[0]!.style.left).toBe("0%");
    expect(gameBoxes()[1]!.style.left).toBe("50%");
    expect(gameBoxes()[1]!.style.width).toBe("50%");
    expect(screen.getByRole("button", { name: "Side by side" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText(/no main picture, so the preview plays without sound/)).toBeTruthy();
    // Both feeds are videos that follow the clock, which went on playing without a game video to lead it.
    await waitFor(() => expect(player(GAME_2).isPaused).toBe(false));
    expect(player(GAME).isPaused).toBe(false);
    // At the same place, give or take the real milliseconds the clock's own timer has counted since.
    expect(player(GAME).currentTime).toBeCloseTo(100, 1);
    expect(player(GAME_2).currentTime).toBeCloseTo(100, 1);
    await user.click(screen.getByRole("button", { name: "❚❚ Pause" }));
    expect([GAME, GAME_2, CAM_A].map((t) => player(t).isPaused)).toEqual([true, true, true]);
    // A seek moves both.
    await user.click(screen.getByRole("button", { name: "Forward 5 seconds" }));
    const now = player(GAME).currentTime;
    expect(now).toBeGreaterThanOrEqual(105);
    expect(player(GAME_2).currentTime).toBe(now);

    // Ben's feed without its sound: a game feed in a box has a sound checkbox like any track with sound.
    await user.click(screen.getByRole("checkbox", { name: "Ben's POV audio" }));
    await fiveSeconds(user);
    const layout = await sentLayout(user);
    expect("gameTrackId" in layout).toBe(false);
    expect(layout.cams.map((cam: { trackId: string }) => cam.trackId)).toEqual([GAME, GAME_2, CAM_A]);
    expect(layout.cams[0]).toEqual({ trackId: GAME, x: 0, y: expect.closeTo(0.25, 10), w: 0.5 });
    expect(layout.cams[1]).toEqual({ trackId: GAME_2, x: 0.5, y: expect.closeTo(0.25, 10), w: 0.5 });
    expect(layout.audioTrackIds).toEqual([GAME, MIC]);
  });

  it("draws picture in picture as the main feed with the other in a box, and sends it so", async () => {
    const user = await open(twoFeeds());
    await user.click(screen.getByRole("button", { name: "Picture in picture" }));
    expect(screen.getByLabelText("Game video: Switch")).toBeTruthy();
    expect(screen.getByTestId("frame").className).not.toContain("no-game");
    expect(gameBoxes().map((box) => box.dataset.cam)).toEqual([GAME_2]);
    // The small feed follows the main one.
    await seekTo(40);
    expect(player(GAME_2).currentTime).toBe(40);

    await fiveSeconds(user);
    const layout = await sentLayout(user);
    expect(layout.gameTrackId).toBe(GAME);
    expect(layout.cams.map((cam: { trackId: string }) => cam.trackId)).toEqual([GAME_2, CAM_A]);
    expect(layout.cams[0]).toEqual({
      trackId: GAME_2,
      x: expect.closeTo(0.705, 10),
      y: expect.closeTo(0.02, 10),
      w: expect.closeTo(0.28, 10),
    });
  });

  it("swaps which feed is large when another game view is chosen in picture in picture", async () => {
    const user = await open(twoFeeds());
    await user.click(screen.getByRole("button", { name: "Picture in picture" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Game view" }), GAME_2);
    expect(screen.getByLabelText("Game video: Ben's POV")).toBeTruthy();
    expect(gameBoxes().map((box) => box.dataset.cam)).toEqual([GAME]);
    await fiveSeconds(user);
    const layout = await sentLayout(user);
    expect(layout.gameTrackId).toBe(GAME_2);
    expect(layout.cams[0].trackId).toBe(GAME);
  });

  it("sends a dragged and resized game box where it was put", async () => {
    const user = await open(twoFeeds());
    await user.click(screen.getByRole("button", { name: "Picture in picture" }));
    frameOf1000By500();
    const box = gameBoxes()[0]!;
    // 100 px left and 50 px down in a 1000 x 500 frame, then 50 px narrower by the corner.
    fireEvent.pointerDown(box, { clientX: 800, clientY: 40, pointerId: 1, buttons: 1 });
    fireEvent.pointerMove(box, { clientX: 700, clientY: 90, pointerId: 1, buttons: 1 });
    fireEvent.pointerUp(box, { clientX: 700, clientY: 90, pointerId: 1 });
    const corner = box.querySelector<HTMLElement>("[data-resize]")!;
    fireEvent.pointerDown(corner, { clientX: 900, clientY: 300, pointerId: 1, buttons: 1 });
    fireEvent.pointerMove(box, { clientX: 850, clientY: 300, pointerId: 1, buttons: 1 });
    fireEvent.pointerUp(box, { clientX: 850, clientY: 300, pointerId: 1 });
    // Changed by hand: no longer the ready-made layout.
    expect(screen.getByRole("button", { name: "Picture in picture" }).getAttribute("aria-pressed")).toBe("false");

    await fiveSeconds(user);
    const layout = await sentLayout(user);
    expect(layout.gameTrackId).toBe(GAME);
    const sent = layout.cams.find((cam: { trackId: string }) => cam.trackId === GAME_2);
    expect(sent).toEqual({
      trackId: GAME_2,
      x: expect.closeTo(0.605, 10),
      y: expect.closeTo(0.12, 10),
      w: expect.closeTo(0.23, 10),
    });
    // What was sent is what the box on screen shows; grabbed last, it is drawn on top.
    expect(Number.parseFloat(box.style.left)).toBeCloseTo(sent.x * 100, 8);
    expect(Number.parseFloat(box.style.top)).toBeCloseTo(sent.y * 100, 8);
    expect(Number.parseFloat(box.style.width)).toBeCloseTo(sent.w * 100, 8);
    expect(layout.cams.at(-1).trackId).toBe(GAME_2);
  });

  it("goes back to one game picture with Game and cameras", async () => {
    const user = await open(twoFeeds());
    await user.click(screen.getByRole("button", { name: "Side by side" }));
    await user.click(screen.getByRole("button", { name: "Game and cameras" }));
    expect(screen.getByLabelText("Game video: Switch")).toBeTruthy();
    expect(gameBoxes()).toHaveLength(0);
    await fiveSeconds(user);
    const layout = await sentLayout(user);
    expect(layout.gameTrackId).toBe(GAME);
    expect(layout.cams.map((cam: { trackId: string }) => cam.trackId)).toEqual([CAM_A]);
  });

  it("remembers side by side for the next visit, and Reset layout undoes it", async () => {
    const user = await open(twoFeeds());
    await user.click(screen.getByRole("button", { name: "Side by side" }));
    cleanup();
    players = new Map();

    const again = await open(twoFeeds());
    expect(screen.queryByLabelText(/^Game video:/)).toBeNull();
    expect(gameBoxes().map((box) => box.style.left)).toEqual(["0%", "50%"]);
    await again.click(screen.getByRole("button", { name: "Reset layout" }));
    expect(screen.getByLabelText("Game video: Switch")).toBeTruthy();
    expect(gameBoxes()).toHaveLength(0);
    void user;
  });

  it("loads a layout saved before game feeds could be boxes", async () => {
    // What the page wrote before this change: cameras only.
    localStorage.setItem(
      `smashclips.layout.${SESSION}`,
      JSON.stringify({ pos: { [CAM_A]: { x: 0.4, y: 0.3, w: 0.25 } }, on: { [CAM_A]: true }, order: [CAM_A] }),
    );
    await open(twoFeeds());
    const camA = document.querySelector<HTMLElement>(`[data-cam="${CAM_A}"]`)!;
    expect([camA.style.left, camA.style.top, camA.style.width]).toEqual(["40%", "30%", "25%"]);
    expect(screen.getByLabelText("Game video: Switch")).toBeTruthy();
    expect(gameBoxes()).toHaveLength(0);
  });

  it("makes suggested clips in the layout chosen for the list", async () => {
    const detail = twoFeeds({ markers: [marker(40, 65, "Game 1")] });
    const user = await open(detail);
    const picker = screen.getByRole("combobox", { name: "Layout for suggested clips" });
    expect(within(picker).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Game and cameras",
      "Side by side",
      "Picture in picture",
    ]);
    await user.selectOptions(picker, "side-by-side");
    api.clips.create.mockResolvedValue(clip(NEW_CLIP, { start: 57, end: 68 }));
    await user.click(within(suggestionRows()[0]!).getByRole("button", { name: /^Make clip/ }));
    const { layout } = api.clips.create.mock.calls[0]![0].payload;
    expect(layout).toEqual(suggestedFor(detail, "side-by-side")[0]!.layout);
    expect("gameTrackId" in layout).toBe(false);
    expect(layout.cams.slice(0, 2).map((cam: { trackId: string }) => cam.trackId)).toEqual([GAME, GAME_2]);
    // The stage was not touched.
    expect(screen.getByLabelText("Game video: Switch")).toBeTruthy();
  });

  it("edits a side-by-side suggestion on the stage", async () => {
    const user = await open(twoFeeds({ markers: [marker(40, 65, "Game 1")] }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Layout for suggested clips" }), "side-by-side");
    await user.click(within(suggestionRows()[0]!).getByRole("button", { name: /^Edit/ }));
    expect(screen.queryByLabelText(/^Game video:/)).toBeNull();
    expect(gameBoxes().map((box) => box.dataset.cam)).toEqual([GAME, GAME_2]);
    expect(screen.getByTestId("now").textContent).toBe("0:57.00 / 1:00:00");
    expect(player(GAME_2).currentTime).toBe(57);
  });

  it("refuses more than eight boxes, and says so", async () => {
    const cams = Array.from({ length: 9 }, (_, i) => track(id(100 + i), "camera", `Seat ${i + 1}`));
    const user = await open(session({ tracks: [track(GAME, "game", "Switch", { hasAudio: true }), ...cams] }));
    // The page opens with as many as a clip can hold.
    expect(document.querySelectorAll("[data-cam]")).toHaveLength(8);
    await user.click(screen.getByRole("checkbox", { name: "Seat 9 cam" }));
    expect(document.querySelectorAll("[data-cam]")).toHaveLength(9);
    await fiveSeconds(user);
    await user.click(screen.getByRole("button", { name: "Make clip" }));
    expect(screen.getByRole("alert").textContent).toBe(
      "A clip can have at most 8 boxes (cameras and small game pictures); this one has 9. Untick some first.",
    );
    expect(api.clips.create).not.toHaveBeenCalled();

    // With one unticked it goes through, with eight.
    await user.click(screen.getByRole("checkbox", { name: "Seat 1 cam" }));
    const layout = await (async () => {
      api.clips.create.mockResolvedValue(clip(NEW_CLIP));
      await user.click(screen.getByRole("button", { name: "Make clip" }));
      return api.clips.create.mock.calls[0]![0].payload.layout;
    })();
    expect(layout.cams).toHaveLength(8);
  });
});
