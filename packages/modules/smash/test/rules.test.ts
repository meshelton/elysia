import { MatchCorrected, type Observation } from "@smash-clips/core";
import { describe, expect, it } from "vitest";
import { gameObservations, observe, type SmashObservationKind } from "../src/index.ts";
import { duel, facts, p, pprct, shelly, szunami, world } from "./support.ts";

const without = (observations: ReadonlyArray<Observation>, ...kinds: ReadonlyArray<SmashObservationKind>) =>
  observations.filter((observation) => !kinds.includes(observation.kind as SmashObservationKind));
const types = (events: ReadonlyArray<{ readonly type: string }>) => events.map((event) => event.type);

describe("a clean game", () => {
  it("becomes one match with its players, characters, stage, KOs and result", () => {
    const w = world();
    const events = w.observe(gameObservations(duel(100)));
    const [match, ...rest] = w.views();
    expect(rest).toEqual([]);
    expect(match).toMatchObject({
      startedAt: 100,
      endedAt: 195,
      mode: "1v1",
      stage: "battlefield",
      runId: "live",
      resultsRead: true,
      corrected: false,
      deleted: false,
      notes: [],
    });
    expect(match!.players).toMatchObject([
      { port: 1, name: "shelly", playerId: shelly.id, displayName: "Shelly", character: "roy", place: 1, kos: 2, falls: 1, startingStocks: 2, stocksLeft: 1 },
      { port: 2, name: "szunami", playerId: szunami.id, character: "mii-brawler", place: 2, kos: 1, falls: 2, stocksLeft: 0 },
    ]);
    expect(match!.kos).toMatchObject([
      { at: 130, port: 2, byPort: 1, credit: "seen", stocksLeft: 1, percent: 132 },
      { at: 161, port: 1, byPort: 2, credit: "seen", stocksLeft: 1 },
      { at: 194.5, port: 2, byPort: 1, credit: "seen", stocksLeft: 0 },
    ]);
    // The core's vocabulary carries the match; the module's events carry the rest.
    expect(new Set(types(events))).toEqual(
      new Set(["MatchDetected", "MatchStarted", "PlayerIdentified", "MatchEnded", "smash/PortRead", "smash/StageRead", "smash/KO", "smash/KOCredited", "smash/ResultsRead"]),
    );
    expect(types(events).filter((type) => type === "PlayerIdentified")).toHaveLength(2);
    const started = events.find((event) => event.type === "MatchStarted")!.payload as { mode: string; runId: string };
    expect(started).toMatchObject({ mode: "1v1", runId: "live", startedAt: 100 });
    // Everyone is known and one is left standing, so the end names the placements.
    const ended = events.find((event) => event.type === "MatchEnded")!.payload;
    expect(ended).toEqual({ endedAt: 195, outcome: [[shelly.id], [szunami.id]], runId: "live" });
  });

  it("records every event with the run it came from", () => {
    const w = world();
    const events = w.observe(gameObservations(duel(100)), "offline-1");
    expect(events.every((event) => (event.payload as { runId?: string }).runId === "offline-1")).toBe(true);
  });
});

describe("start and end", () => {
  it("the meters alone make a game pending, which nothing shows", () => {
    const w = world();
    w.observe([observe("hud", 97, { meters: [{ port: 1, name: "shelly", stocks: 3 }, { port: 2, name: "szunami", stocks: 3 }] })]);
    expect(w.views()).toEqual([]);
    w.observe([observe("go", 100, {})]);
    expect(w.views()).toMatchObject([{ startedAt: 100, mode: "1v1" }]);
  });

  it("a go with no meters before it starts a game by itself, and the meters are read when they come", () => {
    const w = world();
    w.observe([observe("go", 100, {})]);
    expect(w.views()).toMatchObject([{ startedAt: 100, players: [] }]);
    // Half a minute late, as when the picture took a while to become readable.
    w.observe([observe("hud", 131, { meters: [{ port: 1, name: "shelly" }, { port: 2, name: "pprct." }] })]);
    expect(w.views()[0]!.players.map((player) => player.playerId)).toEqual([shelly.id, pprct.id]);
    expect(w.views()[0]!.mode).toBe("1v1");
  });

  it("a missed go: the game starts when its meters appeared, once they have been there ten seconds", () => {
    const w = world();
    w.observe(without(gameObservations(duel(100)), "go"));
    expect(w.views()).toMatchObject([{ startedAt: 97, endedAt: 195, mode: "1v1" }]);
    expect(w.views()[0]!.players.map((player) => player.place)).toEqual([1, 2]);
  });

  it("a second go within ten seconds is the same start; a later one ends the game and starts the next", () => {
    const w = world();
    w.observe([observe("go", 100, {}), observe("go", 100.3, {}), observe("go", 107, {})]);
    expect(w.views()).toHaveLength(1);
    w.observe([observe("go", 400, {})]);
    expect(w.views()).toMatchObject([{ startedAt: 100, endedAt: 400 }, { startedAt: 400 }]);
  });

  it("a missed game-set is replaced by the results screen, a screen change, or the next go", () => {
    for (const [kinds, endedAt] of [
      [["game-set"], 199],
      [["game-set", "screen"], 207],
    ] as const) {
      const w = world();
      w.observe(without(gameObservations(duel(100)), ...kinds));
      expect(w.views()).toMatchObject([{ startedAt: 100, endedAt }]);
      expect(w.views()[0]!.players.map((player) => player.place)).toEqual([1, 2]);
    }
    const w = world();
    w.observe(without(gameObservations(duel(100)), "game-set", "screen", "results"));
    // With no screen change reported either, the next "GO!" is what ends it.
    w.observe(without(gameObservations(duel(400)), "screen"));
    expect(w.views().map((match) => [match.startedAt, match.endedAt])).toEqual([[100, 400], [400, 495]]);
  });

  it("ignores a game-set with no game open, or within ten seconds of the start", () => {
    const w = world();
    expect(w.observe([observe("game-set", 50, {})])).toEqual([]);
    w.observe([observe("go", 100, {}), observe("game-set", 104, {})]);
    expect(w.views()).toMatchObject([{ startedAt: 100 }]);
    expect(w.views()[0]!.endedAt).toBeUndefined();
  });

  it("meters that nothing follows were not a game, and do not swallow the next one", () => {
    const w = world();
    w.observe([observe("hud", 20, { meters: [{ port: 1 }, { port: 2 }] })]);
    w.observe(gameObservations(duel(300)));
    expect(w.views()).toMatchObject([{ startedAt: 300, endedAt: 395 }]);
  });

  it("the HUD still on screen just after GAME! does not start another game", () => {
    const w = world();
    w.observe(gameObservations(duel(100, { results: false })));
    w.observe([observe("hud", 198, { meters: [{ port: 1, stocks: 1 }, { port: 2, stocks: 0 }] })]);
    w.observe([observe("hud", 199, { meters: [{ port: 1, stocks: 1 }, { port: 2, stocks: 0 }] })]);
    expect(w.views()).toHaveLength(1);
    expect(w.log().detected).toHaveLength(1);
  });
});

describe("mode", () => {
  const meters = (colours: ReadonlyArray<"red" | "blue" | "yellow" | "green">) =>
    colours.map((colour, index) => ({ port: index + 1, colour, stocks: 3 }));
  it.each([
    [["red", "blue"], "1v1"],
    [["red", "blue", "yellow"], "ffa"],
    [["red", "blue", "yellow", "green"], "ffa"],
    [["red", "blue", "red", "blue"], "2v2"],
    [["red", "red", "blue", "blue"], "2v2"],
    [["red", "red", "red", "blue"], "ffa"],
  ] as const)("meters coloured %j are a %s", (colours, mode) => {
    const w = world();
    w.observe([observe("hud", 97, { meters: meters(colours) }), observe("go", 100, {})]);
    expect(w.views()[0]!.mode).toBe(mode);
  });

  it("team mates share a team and a place in a 2v2", () => {
    const w = world();
    w.observe(
      gameObservations({
        start: 100,
        end: 260,
        stocks: 1,
        players: [p(1, "shelly", "Roy", "red"), p(2, "szunami", "Fox", "blue"), p(3, "pprct.", "Ness", "red"), p(4, "mk", "Kirby", "blue")],
        kos: [{ at: 150, port: 2, by: 1 }, { at: 200, port: 3, by: 4 }, { at: 259.5, port: 4, by: 1 }],
      }),
    );
    const [match] = w.views();
    expect(match!.mode).toBe("2v2");
    expect(match!.players.map((player) => [player.team, player.place])).toEqual([["red", 1], ["blue", 2], ["red", 1], ["blue", 2]]);
  });

  it("a meter that first shows up late in a game is ignored", () => {
    const w = world();
    w.observe([observe("hud", 97, { meters: [{ port: 1 }, { port: 2 }] }), observe("go", 100, {})]);
    w.observe([observe("hud", 105, { meters: [{ port: 1 }, { port: 2 }, { port: 3 }] })]);
    w.observe([observe("hud", 160, { meters: [{ port: 1 }, { port: 2 }, { port: 3 }, { port: 4 }] })]);
    expect(w.views()[0]!.players.map((player) => player.port)).toEqual([1, 2, 3]);
    expect(w.views()[0]!.mode).toBe("ffa");
  });
});

describe("players", () => {
  it("matches a misread nickname to the closest known one, and leaves a stranger unnamed", () => {
    const w = world();
    const events = w.observe([
      observe("hud", 97, { meters: [{ port: 1, name: "she1ly" }, { port: 2, name: "SZUNAMI" }, { port: 3, name: "xX_rando_Xx" }] }),
      observe("go", 100, {}),
    ]);
    const reads = events.filter((event) => event.type === "smash/PortRead").map((event) => event.payload);
    expect(reads).toMatchObject([
      { port: 1, name: "she1ly", playerId: shelly.id, nameMatch: "fuzzy" },
      { port: 2, name: "SZUNAMI", playerId: szunami.id, nameMatch: "exact" },
      { port: 3, name: "xX_rando_Xx" },
    ]);
    expect(reads[2]).not.toHaveProperty("playerId");
    expect(events.filter((event) => event.type === "PlayerIdentified").map((event) => (event.payload as any).playerId)).toEqual([shelly.id, szunami.id]);
    expect(w.views()[0]!.players.map((player) => player.playerId)).toEqual([shelly.id, szunami.id, undefined]);
  });

  it("keeps the first reading of a meter, except that a name we can place replaces one we could not", () => {
    const w = world();
    w.observe([
      observe("hud", 97, { meters: [{ port: 1, name: "sh~~", character: "roy", stocks: 3 }, { port: 2, name: "szunami", character: "fox", stocks: 3 }] }),
      observe("go", 100, {}),
      observe("hud", 110, { meters: [{ port: 1, name: "shelly", character: "marth", stocks: 3 }, { port: 2, name: "pprct.", character: "ness", stocks: 3 }] }),
    ]);
    expect(w.views()[0]!.players).toMatchObject([
      { port: 1, name: "shelly", playerId: shelly.id, character: "roy" },
      { port: 2, name: "szunami", playerId: szunami.id, character: "fox" },
    ]);
  });

  it("names a player once per game, however often the meter is read", () => {
    const w = world();
    const events = [
      ...w.observe(gameObservations(duel(100))),
      ...w.observe(gameObservations(duel(100))),
    ];
    expect(events.filter((event) => event.type === "PlayerIdentified")).toHaveLength(2);
  });
});

describe("KOs", () => {
  const open = (w: ReturnType<typeof world>, stocks = 3) =>
    w.observe([
      observe("hud", 97, { meters: [{ port: 1, name: "shelly", stocks }, { port: 2, name: "szunami", stocks }] }),
      observe("go", 100, {}),
    ]);

  it("a stock count that dropped with no KO seen becomes an inferred KO", () => {
    const w = world();
    open(w);
    w.observe([observe("hud", 140, { meters: [{ port: 1, stocks: 3 }, { port: 2, stocks: 1 }] })]);
    expect(w.views()[0]!.kos).toMatchObject([
      { at: 140, port: 2, stocksLeft: 2, inferred: true, byPort: 1, credit: "assumed" },
      { at: 140, port: 2, stocksLeft: 1, inferred: true },
    ]);
    // The same count again, or a higher one (a misread), changes nothing.
    expect(w.observe([observe("hud", 141, { meters: [{ port: 1, stocks: 3 }, { port: 2, stocks: 1 }] })])).toEqual([]);
    expect(w.observe([observe("hud", 142, { meters: [{ port: 1, stocks: 3 }, { port: 2, stocks: 3 }] })])).toEqual([]);
  });

  it("a KO reported twice, or seen and then counted, is one KO", () => {
    const w = world();
    open(w);
    w.observe([observe("ko", 140, { port: 2 }), observe("ko", 141.5, { port: 2 }), observe("hud", 142, { meters: [{ port: 1, stocks: 3 }, { port: 2, stocks: 2 }] })]);
    expect(w.views()[0]!.kos).toHaveLength(1);
    // Counted first and seen after (the two arrived out of order): still one.
    w.observe([observe("hud", 180.6, { meters: [{ port: 1, stocks: 2 }, { port: 2, stocks: 2 }] })]);
    w.observe([observe("ko", 180, { port: 1 })]);
    expect(w.views()[0]!.kos.map((ko) => [ko.port, ko.at])).toEqual([[2, 140], [1, 180.6]]);
  });

  it("a KO's own stock count fills in KOs that went unseen before it", () => {
    const w = world();
    open(w);
    w.observe([observe("ko", 150, { port: 1, stocks: 1, percent: 120 })]);
    expect(w.views()[0]!.kos).toMatchObject([
      { port: 1, stocksLeft: 2, inferred: true },
      { port: 1, stocksLeft: 1, percent: 120 },
    ]);
    expect(w.views()[0]!.kos[1]).not.toHaveProperty("inferred");
  });

  it("ignores a KO for a port that is not playing, or that has no stocks left", () => {
    const w = world();
    open(w, 1);
    expect(w.observe([observe("ko", 130, { port: 4 })])).toEqual([]);
    w.observe([observe("ko", 140, { port: 2 })]);
    expect(w.observe([observe("ko", 150, { port: 2 })])).toEqual([]);
  });

  it("takes the last KO a moment after GAME!, and nothing long after", () => {
    const w = world();
    open(w, 1);
    w.observe([observe("game-set", 200, {})]);
    w.observe([observe("ko", 200.4, { port: 2 }), observe("ko-credit", 200.6, { port: 1 })]);
    expect(w.views()[0]!.kos).toMatchObject([{ at: 200.4, port: 2, byPort: 1, credit: "seen" }]);
    expect(w.observe([observe("ko", 230, { port: 1 })])).toEqual([]);
  });

  it("credits go to the nearest KO of someone else, whichever was reported first", () => {
    const w = world();
    w.observe([
      observe("hud", 97, { meters: [1, 2, 3].map((port) => ({ port, stocks: 3 })) }),
      observe("go", 100, {}),
      observe("ko-credit", 149.5, { port: 3 }),
      observe("ko", 150, { port: 1 }),
      observe("ko", 151, { port: 2 }),
      observe("ko-credit", 151.2, { port: 1 }),
      observe("ko-credit", 151.4, { port: 1 }),
      observe("ko", 170, { port: 3 }),
    ]);
    expect(w.views()[0]!.kos.map((ko) => [ko.port, ko.byPort, ko.credit])).toEqual([
      [1, 3, "seen"],
      [2, 1, "seen"],
      // Three players and nobody seen getting it: not guessed.
      [3, undefined, undefined],
    ]);
    expect(w.views()[0]!.players.map((player) => player.kos)).toEqual([1, 0, 1]);
  });

  it("a late observation is filed under the game it happened in", () => {
    const w = world();
    // The first game's second KO, and every stock count after it, went missing.
    w.observe(gameObservations(duel(100, { results: false })).filter((observation) => !(observation.at >= 161 && observation.kind !== "game-set")));
    w.observe(gameObservations(duel(400)));
    w.observe([observe("ko", 161, { port: 1 }), observe("ko", 194.5, { port: 2 }), observe("stage", 101, { stage: "Smashville" })]);
    const [first, second] = w.views();
    expect(first!.kos.map((ko) => ko.at)).toEqual([130, 161, 194.5]);
    expect(first!.stage).toBe("battlefield");
    expect(second!.kos).toHaveLength(3);
  });

  it("a KO that arrives after a later stock count already counted it is not counted twice", () => {
    const w = world();
    open(w, 2);
    w.observe([observe("hud", 180, { meters: [{ port: 1, stocks: 1 }, { port: 2, stocks: 2 }] })]);
    expect(w.observe([observe("ko", 150, { port: 1 })])).toEqual([]);
    expect(w.views()[0]!.kos).toMatchObject([{ at: 180, port: 1, inferred: true }]);
  });

  it("stocks first read after a KO was seen still give the right starting count", () => {
    const w = world();
    w.observe([observe("go", 100, {}), observe("ko", 140, { port: 2 })]);
    w.observe([observe("hud", 150, { meters: [{ port: 1, stocks: 3 }, { port: 2, stocks: 2 }] })]);
    expect(w.views()[0]!.players).toMatchObject([{ startingStocks: 3, stocksLeft: 3 }, { startingStocks: 3, stocksLeft: 2 }]);
  });
});

describe("stage", () => {
  it("keeps the first reading, takes one from just before the game was found, and drops one with no game", () => {
    const w = world();
    expect(w.observe([observe("stage", 50, { stage: "Smashville" })])).toEqual([]);
    w.observe([observe("go", 100, {})]);
    w.observe([observe("stage", 96, { stage: "Pokémon Stadium 2" }), observe("stage", 120, { stage: "Final Destination" })]);
    expect(w.views()[0]!.stage).toBe("pokemon-stadium-2");
  });
});

describe("the results screen always wins", () => {
  it("over who played, their characters and how many stocks they lost, and says where it differed", () => {
    const w = world();
    const game = duel(100, { results: false });
    // The meters were misread: Marth for Roy, and a KO of port 1 went unseen.
    const seen = gameObservations({ ...game, players: [p(1, "shelly", "Marth"), p(2, "szunami", "Mii Brawler")] }).filter(
      (observation) => !(observation.at >= 161 && observation.at < 162),
    ).map((observation) =>
      observation.kind === "hud" && observation.at > 162
        ? observe("hud", observation.at, { meters: [{ port: 1, stocks: 2 }, { port: 2, stocks: 0 }] })
        : observation,
    );
    w.observe(seen);
    expect(w.views()[0]!.players).toMatchObject([{ character: "marth", falls: 0, place: 1 }, { falls: 2, place: 2 }]);

    w.observe([
      observe("results", 207, {
        players: [
          { port: 1, place: 1, name: "shelly", character: "roy", kos: 2, falls: 1, selfDestructs: 0, damageGiven: 310.5 },
          { port: 2, place: 2, name: "szunami", character: "mii-brawler", kos: 1, falls: 2, selfDestructs: 0 },
        ],
      }),
    ]);
    const [match] = w.views();
    expect(match!.resultsRead).toBe(true);
    expect(match!.players).toMatchObject([
      { character: "roy", kos: 2, falls: 1, stocksLeft: 1, damageGiven: 310.5, place: 1 },
      { character: "mii-brawler", kos: 1, falls: 2, place: 2 },
    ]);
    expect(match!.notes).toEqual([
      "Port 1: the results screen shows Roy; the meter was read as Marth.",
      "Port 1: the results screen counts 1 falls; 0 were seen during the game.",
    ]);
  });

  it("names the winner when the game itself could not, and replaces an earlier reading", () => {
    const w = world();
    w.observe([observe("go", 100, {}), observe("game-set", 220, {})]);
    expect(w.views()[0]!.players).toEqual([]);
    const panel = (winner: number) => ({
      players: [
        { port: 1, place: winner === 1 ? 1 : 2, name: "shelly", character: "roy" },
        { port: 2, place: winner === 2 ? 1 : 2, name: "pprct.", character: "mii-brawler" },
      ],
    });
    const first = w.observe([observe("results", 232, panel(2))]);
    expect(first.map((event) => event.type)).toEqual(["smash/ResultsRead", "PlayerIdentified", "PlayerIdentified"]);
    expect(w.observe([observe("results", 233, panel(2))])).toEqual([]);
    w.observe([observe("results", 234, panel(1))]);
    expect(w.views()[0]!.players.map((player) => [player.playerId, player.place])).toEqual([[shelly.id, 1], [pprct.id, 2]]);
  });

  it("ends a game that is still open, and is ignored long after one", () => {
    const w = world();
    w.observe([observe("go", 100, {})]);
    const events = w.observe([observe("results", 230, { players: [{ port: 1, place: 1, name: "shelly" }, { port: 2, place: 2, name: "szunami" }] })]);
    expect(events.at(-1)).toMatchObject({ type: "MatchEnded", payload: { endedAt: 230, outcome: [[shelly.id], [szunami.id]] } });
    expect(w.observe([observe("results", 600, { players: [{ port: 1, place: 2 }, { port: 2, place: 1 }] })])).toEqual([]);
  });
});

describe("what a detector may send that the rules do not know", () => {
  it("an unknown kind, or data that does not fit, is skipped", () => {
    const w = world();
    expect(w.observe([{ kind: "final-smash", at: 10, data: {} }])).toEqual([]);
    expect(w.observe([{ kind: "ko", at: 10, data: { port: "two" } }])).toEqual([]);
    expect(w.observe([{ kind: "hud", at: 10, data: { meters: [{ port: 9 }] } }])).toEqual([]);
    expect(w.observe([{ kind: "go", at: -5, data: {} }])).toEqual([]);
    expect(w.views()).toEqual([]);
  });
});

describe("a three-player free-for-all nobody won", () => {
  it("holds three players, one of them a stranger, and no winner", () => {
    const w = world();
    w.observe(
      gameObservations({
        start: 433.32,
        end: 574.8,
        results: false,
        players: [p(1, "shelly", "Roy"), p(2, "szunami", "Mii Brawler"), p(3, "who dis", "Mii Brawler")],
        kos: [{ at: 480, port: 3, by: 1 }],
      }),
    );
    const [match] = w.views();
    expect(facts(match!)).toMatchObject({ mode: "ffa", ended: true });
    expect(match!.players.map((player) => [player.name, player.playerId, player.place])).toEqual([
      ["shelly", shelly.id, undefined],
      ["szunami", szunami.id, undefined],
      ["who dis", undefined, undefined],
    ]);
    const ended = w.events().find((event) => event.type === "MatchEnded")!.payload;
    expect(ended).not.toHaveProperty("outcome");
    // A person can still say who won.
    w.record(match!.id, { definition: MatchCorrected, payload: { correctedByUserId: "u", fields: { "smash/places": { 1: 2, 2: 1, 3: 3 } } } });
    expect(w.views()[0]!.players.map((player) => player.place)).toEqual([2, 1, 3]);
  });
});

describe("what today's detector sends (D47)", () => {
  const meters = (stocks: [number, number]) => [
    { port: 1, name: "shelly", character: "roy", stocks: stocks[0] },
    { port: 2, name: "szunami", character: "mii-brawler", stocks: stocks[1] },
  ];

  it("a game-set's stock counts fill in a last KO that went unseen, and so name the winner", () => {
    const w = world();
    w.observe([observe("go", 100, {}), observe("hud", 104.5, { meters: meters([2, 2]), since: 96.5 }), observe("ko", 150, { port: 2, stocks: 1 })]);
    w.observe([observe("game-set", 200, { sources: ["sound"], soundAt: 200, meters: [{ port: 1, stocks: 2 }, { port: 2, stocks: 0 }] })]);
    const [match] = w.views();
    expect(match!.kos).toMatchObject([{ at: 150, port: 2, stocksLeft: 1 }, { at: 200, port: 2, stocksLeft: 0, inferred: true }]);
    expect(match!.players.map((player) => player.place)).toEqual([1, 2]);
    // Told again (a detector that restarted and saw the same end), nothing changes.
    expect(w.observe([observe("game-set", 201.5, { meters: [{ port: 1, stocks: 2 }, { port: 2, stocks: 0 }] })])).toEqual([]);
  });

  it("meters with no GO! date the game from when they appeared (`since`)", () => {
    const w = world();
    w.observe([observe("screen", 96.5, { state: "in-game", players: 2 }), observe("hud", 104.5, { meters: meters([3, 3]), since: 96.5 })]);
    w.observe([observe("ko", 130, { port: 2, stocks: 2 }), observe("game-set", 200, { meters: [{ port: 1, stocks: 3 }, { port: 2, stocks: 0 }] })]);
    expect(w.views()).toMatchObject([{ startedAt: 96.5, endedAt: 200 }]);
    // A `since` that reaches back into the game before is not believed.
    w.observe([observe("hud", 216, { meters: meters([3, 3]), since: 199 })]);
    w.observe([observe("ko", 240, { port: 1 })]);
    expect(w.views().map((match) => match.startedAt)).toEqual([96.5, 216]);
  });

  it("damage numbers, labels' confidences and the screens it tells apart change nothing on their own", () => {
    const w = world();
    expect(w.observe([observe("percent", 50, { port: 1, percent: 37 }), observe("screen", 60, { state: "lobby" })])).toEqual([]);
    w.observe([
      observe("go", 100, { sources: ["sound", "picture"], soundAt: 100, soundScore: 0.9, pictureAt: 100.2, pictureScore: 0.8 }),
      observe("hud", 104.5, {
        meters: [
          { port: 1, colour: "red", name: "shelly", nameConfidence: 0.97, character: "roy", characterConfidence: 0.9, stocks: 3 },
          { port: 2, colour: "blue", stocks: 3 },
        ],
        final: false,
        since: 96.5,
      }),
      observe("percent", 120, { port: 2, percent: 48 }),
    ]);
    const [match] = w.views();
    expect(match!.players).toMatchObject([{ port: 1, playerId: shelly.id, character: "roy" }, { port: 2 }]);
    expect(match!.players[1]).not.toHaveProperty("name");
  });

  it("a detector that restarted in the middle of a game keeps it one game with the right outcome", () => {
    const w = world();
    // The first process: the start, the roster and one KO; then it dies.
    w.observe([observe("go", 100, {}), observe("hud", 104.5, { meters: meters([3, 3]), since: 96.5 }), observe("ko", 130, { port: 2, stocks: 2 })]);
    // The second knows nothing of the first: it opens the game afresh from the meters and starts its counts where they are.
    w.observe([
      observe("screen", 150, { state: "in-game", players: 2 }),
      observe("hud", 158, { meters: meters([3, 2]), since: 150 }),
      observe("ko", 170, { port: 2, stocks: 1 }),
      observe("hud", 200, { meters: meters([3, 0]), final: true, since: 150 }),
      observe("game-set", 200, { meters: [{ port: 1, stocks: 3 }, { port: 2, stocks: 0 }] }),
    ]);
    const shown = w.views();
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ startedAt: 100, endedAt: 200 });
    expect(shown[0]!.kos.map((ko) => [ko.port, ko.stocksLeft])).toEqual([[2, 2], [2, 1], [2, 0]]);
    expect(shown[0]!.players.map((player) => player.place)).toEqual([1, 2]);
  });
});
