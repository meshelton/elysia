// @vitest-environment jsdom
// What a session's game module adds to the session page: its own view of the
// matches in place of the plain list, and its highlights among the suggested clips.
import type { Id, SessionDetail, Timestamp, TrackView } from "@smash-clips/core";
import { koHighlights } from "@smash-clips/module-smash";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION, matches, people, players as known } from "../src/features/smash/testing/fixtures.ts";
import { FakePlayer } from "../src/features/viewer/fakePlayer.ts";
import { SessionView } from "../src/features/viewer/SessionView.tsx";

const api = vi.hoisted(() => ({
  sessions: { get: vi.fn(), addMarker: vi.fn() },
  clips: { create: vi.fn(), get: vi.fn(), setVisibility: vi.fn() },
}));
vi.mock("../src/api.ts", () => ({
  run: (call: (client: typeof api) => unknown) => Promise.resolve().then(() => call(api)),
}));
const smash = vi.hoisted(() => ({ smash: { matches: vi.fn(), people: vi.fn(), correct: vi.fn() } }));
vi.mock("../src/features/smash/api.ts", () => ({
  runSmash: (call: (client: typeof smash) => unknown) => Promise.resolve().then(() => call(smash)),
}));

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as Id;
const GAME = id(900);
const track = (trackId: Id, kind: TrackView["kind"], label: string): TrackView => ({
  trackId,
  kind,
  label,
  offset: 0,
  hasAudio: kind === "game",
  previewUrl: `https://media.test/${trackId}.mp4`,
  width: 1280,
  height: 720,
});
const cameras = known.map((player, index) => ({ ...track(id(910 + index), "camera", player.displayName), ownerUserId: player.userId! }));

const session = (more: Partial<SessionDetail> = {}): SessionDetail => ({
  id: SESSION,
  title: "Smash night",
  startedAt: "2026-11-27T20:00:00.000Z" as Timestamp,
  status: "ready",
  duration: 600,
  moduleId: "smash",
  clipCount: 0,
  tracks: [track(GAME, "game", "Switch"), ...cameras.map(({ ownerUserId: _owner, ...view }) => view)],
  markers: [],
  matches: matches.map((match) => ({ id: match.id, sessionId: SESSION, startedAt: match.startedAt, endedAt: match.endedAt!, mode: match.mode! })),
  clips: [],
  // As the server computes them: one per KO, with the cameras of the two players.
  highlights: koHighlights(matches, {
    players: known,
    tracks: cameras.map((camera) => ({ ...camera, original: "x" })),
  }).map((each) => ({ ...each, trackIds: [...each.trackIds] })),
  ...more,
});

let fakes: Map<string, FakePlayer>;
const open = async (detail: SessionDetail) => {
  api.sessions.get.mockResolvedValue(detail);
  const user = userEvent.setup();
  render(
    <SessionView
      sessionId={detail.id}
      deps={{
        createPlayer: (video) => {
          const fake = new FakePlayer(600);
          fakes.set(video.dataset.trackId ?? "", fake);
          return fake;
        },
        pollMs: 5,
      }}
    />,
  );
  await screen.findByRole("heading", { name: detail.title });
  await waitFor(() => {
    if (fakes.size < document.querySelectorAll("video").length) throw new Error("players not attached yet");
  });
  return user;
};

beforeEach(() => {
  fakes = new Map();
  localStorage.clear();
  vi.resetAllMocks();
  smash.smash.matches.mockResolvedValue(matches);
  smash.smash.people.mockResolvedValue(people);
});
afterEach(cleanup);

describe("a Smash session's page", () => {
  it("shows the module's games in place of the plain list of matches, and they move the player", async () => {
    const user = await open(session());
    const games = await screen.findByRole("region", { name: "Games" });
    expect(within(games).getAllByRole("article")).toHaveLength(2);
    expect(screen.queryByRole("region", { name: "Matches" })).toBeNull();
    await user.click(within(games).getByRole("button", { name: "2:41 Szunami KO'd Shelly (at 98%)" }));
    await waitFor(() => expect(fakes.get(GAME)!.currentTime).toBe(156));
  });

  it("suggests a clip for every KO, eight seconds before to three after, with the game and the two players' cameras", async () => {
    await open(session());
    const rows = within(screen.getByRole("list", { name: "Suggested clips" })).getAllByRole("listitem");
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "Suggestion: Shelly (Roy) KO'd Szunami (Mii Brawler) at 2:10",
      "Suggestion: Szunami (Mii Brawler) KO'd Shelly (Roy) at 2:41",
      "Suggestion: Shelly (Roy) KO'd Szunami (Mii Brawler) at 3:14",
      "Suggestion: Shelly (Roy) KO'd pprct. (Mii Brawler) at 8:00",
    ]);
    expect(within(rows[0]!).getByText(/2:02 to 2:13/)).toBeTruthy();

    api.clips.create.mockImplementation(async ({ payload }: { payload: { title: string; start: number; end: number } }) => ({
      id: id(990),
      sessionId: SESSION,
      status: "rendering",
      public: false,
      createdAt: "2026-11-28T10:00:00Z",
      createdByUserId: "u",
      ...payload,
    }));
    api.clips.get.mockReturnValue(new Promise(() => {}));
    await userEvent.setup().click(within(rows[0]!).getByRole("button", { name: /Make clip/ }));
    await waitFor(() => expect(api.clips.create).toHaveBeenCalled());
    const { payload } = api.clips.create.mock.calls[0]![0] as { payload: { title: string; start: number; end: number; layout: { gameTrackId: Id; cams: Array<{ trackId: Id }> } } };
    expect(payload).toMatchObject({ title: "Shelly (Roy) KO'd Szunami (Mii Brawler) at 2:10", start: 122, end: 133 });
    expect(payload.layout.gameTrackId).toBe(GAME);
    // Shelly's and Szunami's cameras, and not the third person's.
    expect(payload.layout.cams.map((cam) => cam.trackId)).toEqual([cameras[0]!.trackId, cameras[1]!.trackId]);
  });

  it("a session of no game keeps the plain list of matches and asks the module nothing", async () => {
    const { moduleId: _module, ...plain } = session({ highlights: [] });
    await open(plain);
    expect(screen.getByRole("region", { name: "Matches" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Games" })).toBeNull();
    expect(smash.smash.matches).not.toHaveBeenCalled();
  });
});
