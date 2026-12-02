// @vitest-environment jsdom
import type { SessionDetail, Timestamp } from "@smash-clips/core";
import type { SmashMatch } from "@smash-clips/module-smash";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BadRequest, Forbidden, Unauthorized } from "effect/http-api/HttpApiError";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onSignInExpired } from "../src/app/signedIn.ts";
import { SessionMatches } from "../src/features/smash/SessionMatches.tsx";
import { SmashAdmin } from "../src/features/smash/SmashAdmin.tsx";
import { StatsPage } from "../src/features/smash/StatsPage.tsx";
import { SESSION, duel, freeForAll, matches, people, pprct, shelly, stats } from "../src/features/smash/testing/fixtures.ts";
import { moduleUi, moduleUis } from "../src/modules/index.ts";

// The pages call `runSmash((api) => api.smash.stats())`; here `api` is this object of mocks.
const api = vi.hoisted(() => ({
  smash: { matches: vi.fn(), correct: vi.fn(), stats: vi.fn(), people: vi.fn() },
  smashAdmin: { unknownNames: vi.fn(), addNickname: vi.fn(), addGuest: vi.fn() },
}));
vi.mock("../src/features/smash/api.ts", async () => {
  const { reportApiError } = await import("../src/app/signedIn.ts");
  return {
    runSmash: (call: (client: typeof api) => Promise<unknown>) =>
      Promise.resolve()
        .then(() => call(api))
        .catch((error: unknown) => {
          reportApiError(error);
          throw error;
        }),
  };
});

const session: SessionDetail = {
  id: SESSION,
  title: "Smash night",
  startedAt: "2026-11-27T20:00:00.000Z" as Timestamp,
  status: "ready",
  duration: 600,
  moduleId: "smash",
  clipCount: 0,
  tracks: [],
  markers: [],
  matches: [],
  clips: [],
  highlights: [],
};

beforeEach(() => {
  vi.resetAllMocks();
  api.smash.matches.mockResolvedValue(matches);
  api.smash.people.mockResolvedValue(people);
  api.smash.stats.mockResolvedValue(stats);
  api.smashAdmin.unknownNames.mockResolvedValue([{ name: "pprct.", games: 1, lastSessionId: SESSION }]);
});
afterEach(cleanup);

describe("the seam", () => {
  it("gives a Smash session its panel, the site a stats page and the admin page its sections, and other sessions nothing", () => {
    expect(moduleUi("smash")?.SessionPanel).toBe(SessionMatches);
    expect(moduleUi("smash")?.pages?.map((page) => [page.path, page.label])).toEqual([["/smash/stats", "Stats"]]);
    expect(moduleUi("smash")?.AdminSections).toBe(SmashAdmin);
    expect(moduleUi(undefined)).toBeUndefined();
    expect(moduleUi("factorio")).toBeUndefined();
    expect(moduleUis.map((ui) => ui.id)).toEqual(["smash"]);
  });
});

describe("a session's games", () => {
  const open = async (onJump = vi.fn()) => {
    const user = userEvent.setup();
    render(<SessionMatches session={session} onJump={onJump} />);
    await screen.findByRole("article", { name: "Game 1" });
    return { user, onJump };
  };
  const game = (number: number) => within(screen.getByRole("article", { name: `Game ${number}` }));

  it("shows each game's players, characters, stocks, KOs and result", async () => {
    await open();
    expect(api.smash.matches).toHaveBeenCalledWith({ params: { sessionId: SESSION } });
    expect(game(1).getByRole("heading", { level: 4 }).textContent).toBe("Game 1 · 1v1 · Battlefield · starts 1:40 · 1:35 long");
    expect(game(1).getByText("Shelly won.")).toBeTruthy();

    const players = within(game(1).getByRole("table", { name: "Players of game 1" }));
    const row = (name: string) => within(players.getByRole("rowheader", { name }).closest("tr")!);
    expect(row("Shelly").getByText("Roy")).toBeTruthy();
    expect(row("Shelly").getByRole("img", { name: "1 of 2 stocks left" })).toBeTruthy();
    expect(row("Shelly").getByText("Winner")).toBeTruthy();
    expect(row("Szunami").getByText("Mii Brawler")).toBeTruthy();
    expect(row("Szunami").getByText("2nd")).toBeTruthy();

    const kos = within(game(1).getByRole("list", { name: "KOs of game 1" })).getAllByRole("button");
    expect(kos.map((button) => button.textContent)).toEqual([
      "2:10 Shelly KO'd Szunami (at 132%)",
      "2:41 Szunami KO'd Shelly (at 98%)",
      "3:14 Shelly KO'd Szunami (at 140%)",
    ]);
  });

  it("shows a game nobody won, with the nickname nobody owns asking who it is", async () => {
    await open();
    expect(game(2).getByText("No winner recorded.")).toBeTruthy();
    expect(game(2).getByText("no results screen")).toBeTruthy();
    const stranger = game(2).getByRole("rowheader", { name: /pprct\./ });
    expect(within(stranger).getByText("who is this?")).toBeTruthy();
    expect(game(2).getByRole("heading", { level: 4 }).textContent).toContain("Free-for-all · Final Destination");
  });

  it("jumps to a game's start, and to a few seconds before a KO", async () => {
    const { user, onJump } = await open();
    await user.click(game(1).getByRole("button", { name: "Watch game 1 from its start" }));
    expect(onJump).toHaveBeenLastCalledWith(100);
    await user.click(game(1).getByRole("button", { name: "2:41 Szunami KO'd Shelly (at 98%)" }));
    expect(onJump).toHaveBeenLastCalledWith(156);
  });

  it("fixes a match: sends only what was changed and shows the match as the server answers", async () => {
    const { user } = await open();
    const fixed: SmashMatch = {
      ...freeForAll,
      corrected: true,
      players: freeForAll.players.map((player) => ({ ...player, place: player.port === 2 ? 1 : player.port === 1 ? 2 : 3, ...(player.port === 3 ? { playerId: pprct.id, displayName: "Pprct" } : {}) })),
    };
    api.smash.correct.mockResolvedValue(fixed);

    const fixButton = game(2).getByRole("button", { name: "Fix this match: game 2" });
    expect(fixButton.getAttribute("aria-expanded")).toBe("false");
    await user.click(fixButton);
    const form = within(game(2).getByRole("form", { name: "Fix game 2" }));
    await user.selectOptions(form.getByRole("combobox", { name: "Who is pprct." }), "Pprct");
    await user.selectOptions(form.getByRole("combobox", { name: "Place of Shelly" }), "2nd");
    await user.selectOptions(form.getByRole("combobox", { name: "Place of Szunami" }), "1st");
    await user.selectOptions(form.getByRole("combobox", { name: "Place of pprct." }), "3rd");
    await user.click(form.getByRole("button", { name: "Save the fix" }));

    await waitFor(() =>
      expect(api.smash.correct).toHaveBeenCalledWith({
        params: { matchId: freeForAll.id },
        payload: {
          players: [{ port: 3, playerId: pprct.id }],
          places: [{ port: 1, place: 2 }, { port: 2, place: 1 }, { port: 3, place: 3 }],
        },
      }),
    );
    expect(await game(2).findByText("Szunami won.")).toBeTruthy();
    expect(game(2).getByText("fixed by hand")).toBeTruthy();
    expect(game(2).queryByRole("form")).toBeNull();
    expect(game(2).queryByText("who is this?")).toBeNull();
  });

  it("says why a fix cannot be sent, and why the server refused one, and keeps the form", async () => {
    const { user } = await open();
    await user.click(game(1).getByRole("button", { name: "Fix this match: game 1" }));
    const form = within(game(1).getByRole("form", { name: "Fix game 1" }));
    await user.click(form.getByRole("button", { name: "Save the fix" }));
    expect(form.getByRole("alert").textContent).toBe("Nothing was changed.");
    expect(api.smash.correct).not.toHaveBeenCalled();

    api.smash.correct.mockRejectedValue(new BadRequest({}));
    const stage = form.getByRole("combobox", { name: "Stage" });
    await user.clear(stage);
    await user.type(stage, "Smashville");
    await user.click(form.getByRole("button", { name: "Save the fix" }));
    expect((await form.findByRole("alert")).textContent).toMatch(/Could not save the fix.*refused/);
    expect((form.getByRole("combobox", { name: "Stage" }) as HTMLInputElement).value).toBe("Smashville");

    await user.click(form.getByRole("button", { name: "Cancel" }));
    expect(game(1).queryByRole("form")).toBeNull();
  });

  it("deletes a game that never was, lists it under deleted games, and puts it back", async () => {
    const { user } = await open();
    api.smash.correct.mockResolvedValueOnce({ ...duel, deleted: true }).mockResolvedValueOnce({ ...duel, deleted: false });
    await user.click(game(1).getByRole("button", { name: "Fix this match: game 1" }));
    await user.click(game(1).getByRole("button", { name: "This was not a game: delete it" }));
    await waitFor(() => expect(api.smash.correct).toHaveBeenCalledWith({ params: { matchId: duel.id }, payload: { deleted: true } }));

    // The other game moves up, and the deleted one waits to be put back.
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(1));
    expect(game(1).getByRole("heading", { level: 4 }).textContent).toContain("Free-for-all");
    await user.click(screen.getByText("Deleted games (1)"));
    await user.click(screen.getByRole("button", { name: "Put it back: the game at 1:40" }));
    await waitFor(() => expect(api.smash.correct).toHaveBeenLastCalledWith({ params: { matchId: duel.id }, payload: { deleted: false } }));
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(2));
    expect(screen.queryByText(/Deleted games/)).toBeNull();
  });

  it("says so when there are no games, and when they cannot be loaded, with a way to try again", async () => {
    api.smash.matches.mockResolvedValueOnce([]);
    const first = render(<SessionMatches session={session} onJump={() => {}} />);
    expect(screen.getByRole("status").textContent).toBe("Loading games…");
    expect(await screen.findByText("No games have been found in this session yet.")).toBeTruthy();
    first.unmount();

    api.smash.matches.mockRejectedValueOnce(new Forbidden({}));
    const user = userEvent.setup();
    render(<SessionMatches session={session} onJump={() => {}} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/Could not load the games.*not allowed/);
    await user.click(screen.getByRole("button", { name: "Try again to load the games" }));
    expect(await screen.findByRole("article", { name: "Game 1" })).toBeTruthy();
  });

  it("tells the shell when the sign-in has run out", async () => {
    const expired = vi.fn();
    const stop = onSignInExpired(expired);
    api.smash.matches.mockRejectedValue(new Unauthorized({}));
    render(<SessionMatches session={session} onJump={() => {}} />);
    await screen.findByRole("alert");
    expect(expired).toHaveBeenCalled();
    stop();
  });
});

describe("the stats page", () => {
  const table = (name: string) => within(screen.getByRole("table", { name }));

  it("shows ratings, records by mode, head-to-head, characters and stages", async () => {
    render(<StatsPage />);
    expect(screen.getByRole("status").textContent).toBe("Loading stats…");
    expect(await screen.findByRole("heading", { level: 1, name: "Smash stats" })).toBeTruthy();
    expect(screen.getByText(/^2 games · 1:58 on average/).textContent).toContain("1v1: 1 (1:35)");

    const ratings = table("Ratings").getAllByRole("row").slice(1);
    expect(ratings.map((row) => within(row).getByRole("rowheader").textContent)).toEqual(["Shelly", "Szunami"]);
    expect(within(ratings[0]!).getByText(stats.players[0]!.rating!.ordinal.toFixed(1))).toBeTruthy();

    const records = within(table("Records by mode").getByRole("rowheader", { name: "Shelly" }).closest("tr")!);
    expect(records.getByText("1–0")).toBeTruthy();
    expect(table("Head-to-head").getByRole("rowheader", { name: "Shelly vs Szunami" })).toBeTruthy();
    expect(table("Characters").getByRole("rowheader", { name: "Roy" })).toBeTruthy();
    expect(table("Stages").getByRole("rowheader", { name: "Battlefield" })).toBeTruthy();
    expect(screen.getByText("No 2v2 games with a result yet.")).toBeTruthy();
    // Every section is a landmark with a name.
    expect(screen.getAllByRole("region").map((region) => region.getAttribute("aria-labelledby"))).toEqual([
      "smash-ratings", "smash-records", "smash-h2h", "smash-characters", "smash-stages", "smash-duos",
    ]);
  });

  it("says so when nothing has been played, and when the stats cannot be loaded", async () => {
    api.smash.stats.mockResolvedValueOnce({ games: 0, byMode: [], players: [], headToHead: [], characters: [], stages: [], duos: [] });
    const first = render(<StatsPage />);
    expect(await screen.findByText(/No finished games yet/)).toBeTruthy();
    first.unmount();

    api.smash.stats.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const user = userEvent.setup();
    render(<StatsPage />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/Could not load the stats.*Could not reach the server/);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("table", { name: "Ratings" })).toBeTruthy();
  });
});

describe("what Smash adds to the admin page", () => {
  const who = () => within(screen.getByRole("region", { name: "Smash: who is this?" }));
  const nicknames = () => within(screen.getByRole("region", { name: "Smash: nicknames" }));
  const open = async () => {
    const user = userEvent.setup();
    render(<SmashAdmin />);
    await who().findByText("pprct.");
    return user;
  };

  it("asks who an unknown nickname is, and gives it to the person picked", async () => {
    const user = await open();
    expect(who().getByText(/in 1 game/)).toBeTruthy();
    expect(who().getByRole("link", { name: "see a session they played in" }).getAttribute("href")).toBe(`/sessions/${SESSION}`);
    const button = who().getByRole("button", { name: "That’s them: pprct." }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    api.smashAdmin.addNickname.mockResolvedValue({});
    api.smashAdmin.unknownNames.mockResolvedValue([]);
    await user.selectOptions(who().getByRole("combobox", { name: "Who is pprct.?" }), "Pprct");
    await user.click(button);
    await waitFor(() => expect(api.smashAdmin.addNickname).toHaveBeenCalledWith({ params: { playerId: pprct.id }, payload: { name: "pprct." } }));
    expect(await who().findByText("Every nickname seen in a game belongs to someone.")).toBeTruthy();
  });

  it("makes a guest of someone new", async () => {
    const user = await open();
    api.smashAdmin.addGuest.mockResolvedValue({});
    await user.selectOptions(who().getByRole("combobox", { name: "Who is pprct.?" }), "Someone new, with no account (a guest)");
    await user.click(who().getByRole("button", { name: "That’s them: pprct." }));
    await waitFor(() => expect(api.smashAdmin.addGuest).toHaveBeenCalledWith({ payload: { displayName: "pprct.", nickname: "pprct." } }));
  });

  it("lists everyone's nicknames and adds another one to a person", async () => {
    const user = await open();
    const row = within(nicknames().getByRole("rowheader", { name: "Shelly" }).closest("tr")!);
    expect(row.getByText("shelly")).toBeTruthy();
    expect(within(nicknames().getByRole("rowheader", { name: "Pprct" }).closest("tr")!).getByText("none yet")).toBeTruthy();

    api.smashAdmin.addNickname.mockResolvedValue({});
    api.smash.people.mockResolvedValue(people.map((person) => (person.id === shelly.id ? { ...person, nicknames: ["shelly", "Shells"] } : person)));
    await user.type(row.getByRole("textbox", { name: "New nickname for Shelly" }), " Shells ");
    await user.click(row.getByRole("button", { name: "Add a nickname for Shelly" }));
    await waitFor(() => expect(api.smashAdmin.addNickname).toHaveBeenCalledWith({ params: { playerId: shelly.id }, payload: { name: "Shells" } }));
    expect(await nicknames().findByText("shelly, Shells")).toBeTruthy();
  });

  it("says why when an answer cannot be saved, and when the lists cannot be loaded", async () => {
    const user = await open();
    api.smashAdmin.addNickname.mockRejectedValue(new Forbidden({}));
    await user.selectOptions(who().getByRole("combobox", { name: "Who is pprct.?" }), "Pprct");
    await user.click(who().getByRole("button", { name: "That’s them: pprct." }));
    expect((await who().findByRole("alert")).textContent).toMatch(/Could not save who “pprct.” is.*not allowed/);
    cleanup();

    api.smashAdmin.unknownNames.mockRejectedValue(new Forbidden({}));
    render(<SmashAdmin />);
    expect((await who().findByRole("alert")).textContent).toMatch(/Could not load the Smash nicknames/);
  });
});
