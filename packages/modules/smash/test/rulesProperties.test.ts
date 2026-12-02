/**
 * Properties of the rules, checked over many random nights. The random
 * numbers are seeded, so a failure names a seed and comes out the same on
 * every run.
 */
import { MatchCorrected, newId, type Observation } from "@smash-clips/core";
import { describe, expect, it } from "vitest";
import {
  FIGHTERS,
  STAGES,
  gameObservations,
  observe,
  playOut,
  seededRandom,
  type MeterColour,
  type SmashMatch,
  type SyntheticGame,
} from "../src/index.ts";
import { facts, p, world } from "./support.ts";

const SEEDS = Array.from({ length: 60 }, (_, index) => index + 1);
const NICKNAMES = ["shelly", "szunami", "pprct.", "mk", "who dis", "guest77"];

const pick = <T>(random: () => number, items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)]!;

/** A night of one to four games in random modes, with the usual gaps between them. */
const night = (random: () => number): ReadonlyArray<SyntheticGame> => {
  const games: Array<SyntheticGame> = [];
  let clock = 20 + random() * 100;
  const count = 1 + Math.floor(random() * 4);
  for (let index = 0; index < count; index++) {
    const mode = pick(random, ["1v1", "1v1", "ffa3", "ffa4", "2v2"] as const);
    const size = mode === "1v1" ? 2 : mode === "ffa3" ? 3 : 4;
    const names = [...NICKNAMES].sort(() => random() - 0.5).slice(0, size);
    const colours: ReadonlyArray<MeterColour> | undefined = mode === "2v2" ? ["red", "blue", "blue", "red"] : undefined;
    const length = 120 + Math.floor(random() * 240);
    const game = playOut(
      {
        start: Math.round(clock * 10) / 10,
        length,
        winner: 1 + Math.floor(random() * size),
        stage: pick(random, STAGES),
        stocks: 2 + Math.floor(random() * 2),
        players: names.map((name, port) => p(port + 1, name, pick(random, FIGHTERS), colours?.[port])),
      },
      random,
    );
    games.push(game);
    clock = game.end + 45 + random() * 200;
  }
  return games;
};

const all = (games: ReadonlyArray<SyntheticGame>): ReadonlyArray<Observation> => games.flatMap(gameObservations);

/** Cut a list into consecutive batches of random sizes. */
const batches = <T>(random: () => number, items: ReadonlyArray<T>): ReadonlyArray<ReadonlyArray<T>> => {
  const out: Array<ReadonlyArray<T>> = [];
  for (let index = 0; index < items.length; ) {
    const size = 1 + Math.floor(random() * 12);
    out.push(items.slice(index, index + size));
    index += size;
  }
  return out;
};

const clean = (games: ReadonlyArray<SyntheticGame>): ReadonlyArray<SmashMatch> => {
  const w = world();
  w.observe(all(games));
  return w.views();
};

describe("over random nights", () => {
  it("a clean night gives one match per game, with the winner the game had", () => {
    for (const seed of SEEDS) {
      const games = night(seededRandom(seed));
      const views = clean(games);
      expect(views.map((match) => [match.startedAt, match.endedAt]), `seed ${seed}`).toEqual(games.map((game) => [game.start, game.end]));
      for (const [index, match] of views.entries()) {
        const game = games[index]!;
        expect(match.players.map((player) => player.falls), `seed ${seed}`).toEqual(
          game.players.map((player) => game.kos.filter((ko) => ko.port === player.port).length),
        );
        expect(match.players.every((player) => player.place !== undefined), `seed ${seed}`).toBe(true);
        expect(match.kos.length, `seed ${seed}`).toBe(game.kos.length);
        expect(match.notes, `seed ${seed}`).toEqual([]);
      }
    }
  });

  it("sending everything again changes nothing", () => {
    for (const seed of SEEDS) {
      const random = seededRandom(seed);
      const observations = all(night(random));
      const w = world();
      w.observe(observations);
      const before = w.views();
      // The whole night again, then again in pieces.
      expect(w.observe(observations), `seed ${seed}`).toEqual([]);
      for (const batch of batches(random, observations)) expect(w.observe(batch), `seed ${seed}`).toEqual([]);
      expect(w.views()).toEqual(before);
    }
  });

  it("how a night is cut into batches does not matter", () => {
    for (const seed of SEEDS) {
      const random = seededRandom(seed);
      const games = night(random);
      const w = world();
      for (const batch of batches(random, all(games))) w.observe(batch);
      expect(w.views().map(({ id: _id, sessionId: _session, ...rest }) => rest), `seed ${seed}`).toEqual(
        clean(games).map(({ id: _id, sessionId: _session, ...rest }) => rest),
      );
    }
  });

  it("repeats a moment apart are recognised: the facts stay the same", () => {
    for (const seed of SEEDS) {
      const random = seededRandom(seed);
      const games = night(random);
      const noisy = all(games).flatMap((observation) => {
        if (random() > 0.4) return [observation];
        // Splashes and KOs may be reported again a little later; a reading of the screen again as it was.
        const jitter = ["go", "game-set", "ko", "ko-credit"].includes(observation.kind) ? random() * 0.8 : 0;
        return [observation, { ...observation, at: observation.at + jitter }];
      });
      const w = world();
      for (const batch of batches(random, noisy)) w.observe(batch);
      expect(w.views().map(facts), `seed ${seed}`).toEqual(clean(games).map(facts));
      expect(w.views().map((match) => match.kos.length), `seed ${seed}`).toEqual(games.map((game) => game.kos.length));
    }
  });

  it("missing splashes, KOs and credits are made up for: same games, same stocks lost, same winners", () => {
    for (const seed of SEEDS) {
      const random = seededRandom(seed);
      const games = night(random);
      const lossy = all(games).filter((observation) => {
        if (observation.kind === "go" || observation.kind === "game-set" || observation.kind === "stage") return random() > 0.4;
        if (observation.kind === "ko" || observation.kind === "ko-credit") return random() > 0.5;
        return true;
      });
      const w = world();
      for (const batch of batches(random, lossy)) w.observe(batch);
      const views = w.views();
      const expected = clean(games);
      expect(views.length, `seed ${seed}`).toBe(expected.length);
      for (const [index, match] of views.entries()) {
        const { stage: _stage, ...rest } = facts(match);
        const { stage: _expectedStage, ...expectedRest } = facts(expected[index]!);
        expect(rest, `seed ${seed}`).toEqual(expectedRest);
        expect(match.kos.length, `seed ${seed}`).toBe(expected[index]!.kos.length);
      }
    }
  });

  it("with the meters lost too, the results screen still gives the players and the winner", () => {
    for (const seed of SEEDS) {
      const random = seededRandom(seed);
      const games = night(random);
      const lossy = all(games).filter((observation) => !["hud", "ko", "ko-credit", "stage"].includes(observation.kind));
      const w = world();
      w.observe(lossy);
      expect(
        w.views().map((match) => match.players.map((player) => [player.name, player.place, player.falls])),
        `seed ${seed}`,
      ).toEqual(clean(games).map((match) => match.players.map((player) => [player.name, player.place, player.falls])));
    }
  });

  it("arriving up to five seconds out of order gives the same facts", () => {
    for (const seed of SEEDS) {
      const random = seededRandom(seed);
      const games = night(random);
      const late = all(games)
        .map((observation) => ({ observation, arrives: observation.at + random() * 5 }))
        .sort((a, b) => a.arrives - b.arrives)
        .map((each) => each.observation);
      const w = world();
      // One at a time: the worst case, since a batch is sorted before it is applied.
      for (const observation of late) w.observe([observation]);
      // The stage is left out: read a second after "GO!", it can arrive before anything else of its
      // game, and a stage with no game to belong to is dropped.
      const sure = (match: SmashMatch) => ({ ...facts(match), stage: undefined });
      expect(w.views().map(sure), `seed ${seed}`).toEqual(clean(games).map(sure));
      expect(w.views().map((match) => match.kos.length), `seed ${seed}`).toEqual(games.map((game) => game.kos.length));
    }
  });

  it("nonsense never breaks anything: every event is valid and every match adds up", () => {
    const kinds = ["go", "game-set", "hud", "stage", "ko", "ko-credit", "results", "screen", "banana"];
    for (const seed of SEEDS) {
      const random = seededRandom(seed);
      const port = () => 1 + Math.floor(random() * 5);
      const junk = (): Observation => {
        const at = Math.round(random() * 2000 * 10) / 10 - 20;
        switch (pick(random, kinds)) {
          case "hud":
            return observe("hud", at, {
              meters: Array.from({ length: Math.floor(random() * 5) }, () => ({
                port: port(),
                ...(random() < 0.5 ? { stocks: Math.floor(random() * 4) } : {}),
                ...(random() < 0.5 ? { name: pick(random, [...NICKNAMES, "", "   ", "sh3lly"]) } : {}),
                ...(random() < 0.3 ? { colour: pick(random, ["red", "blue"] as const) } : {}),
                ...(random() < 0.3 ? { character: pick(random, [...FIGHTERS, "???"]) } : {}),
              })),
            });
          case "ko":
            return observe("ko", at, { port: port(), ...(random() < 0.5 ? { stocks: Math.floor(random() * 4) } : {}) });
          case "ko-credit":
            return observe("ko-credit", at, { port: port(), ...(random() < 0.3 ? { victimPort: port() } : {}) });
          case "stage":
            return observe("stage", at, { stage: pick(random, [...STAGES, "!!!"]) });
          case "results":
            return observe("results", at, {
              players: Array.from({ length: 2 + Math.floor(random() * 3) }, () => ({ port: port(), place: 1 + Math.floor(random() * 4) })),
            });
          case "screen":
            return observe("screen", at, { state: pick(random, ["menu", "in-game", "results", "loading"] as const) });
          case "banana":
            return { kind: "banana", at, data: { peel: true } };
          case "game-set":
            return observe("game-set", at, {});
          default:
            return observe("go", at, {});
        }
      };
      const w = world();
      const observations = Array.from({ length: 300 }, junk);
      // The in-memory log checks every event against its schema and throws on one that does not fit.
      for (const batch of batches(random, observations)) w.observe(batch);
      for (const match of w.views()) {
        if (match.endedAt !== undefined) expect(match.endedAt, `seed ${seed}`).toBeGreaterThan(match.startedAt);
        for (const player of match.players) {
          if (player.stocksLeft !== undefined) expect(player.stocksLeft, `seed ${seed}`).toBeGreaterThanOrEqual(0);
          if (player.place !== undefined) expect(player.place >= 1 && player.place <= 8, `seed ${seed}`).toBe(true);
        }
        const ports = new Set(match.players.map((player) => player.port));
        if (!match.resultsRead) expect(match.kos.every((ko) => ports.has(ko.port)), `seed ${seed}`).toBe(true);
      }
      // All of it again must not throw either. It may add something: an observation that came
      // before its game was known did nothing the first time and is welcome the second.
      w.observe(observations);
    }
  });
});

describe("a new run replacing an old one, over random nights", () => {
  it("keeps the ids of matches both runs found, keeps corrections, and drops what only the old run saw", () => {
    for (const seed of SEEDS) {
      const random = seededRandom(seed);
      const games = night(random);
      const w = world();
      // The live pass: lossy, a little off in its timing, and with one game that was never there.
      const live = all(games)
        .filter((observation) => !(observation.kind === "ko" && random() < 0.5))
        .map((observation) => (observation.kind === "go" ? { ...observation, at: observation.at + random() * 3 } : observation));
      const ghostAt = games.at(-1)!.end + 400;
      w.observe([...live, observe("go", ghostAt, {}), observe("game-set", ghostAt + 60, {})], "live");
      const liveViews = w.views();
      expect(liveViews.length, `seed ${seed}`).toBe(games.length + 1);

      // A person fixes the first game's stage and says the ghost is no match.
      w.record(liveViews[0]!.id, { definition: MatchCorrected, payload: { correctedByUserId: "u", fields: { "smash/stage": "hollow-bastion" } } });

      // The offline pass sees everything properly. Until it is done, both runs' matches are there.
      const runId = `offline-${newId()}`;
      w.observe(all(games), runId);
      expect(w.views().length, `seed ${seed}`).toBe(games.length + 1);
      const superseded = w.supersede(runId);
      expect(superseded.filter((event) => event.stream === "detection").map((event) => event.payload)).toEqual([
        { runId: "live", supersededByRunId: runId },
      ]);

      const views = w.views();
      // The ghost is gone, the real games kept their ids, and the fix is still on the first.
      expect(views.map((match) => match.id), `seed ${seed}`).toEqual(liveViews.slice(0, games.length).map((match) => match.id));
      expect(views.every((match) => match.runId === runId)).toBe(true);
      expect(views[0]!.stage).toBe("hollow-bastion");
      expect(views[0]!.corrected).toBe(true);
      const expected = clean(games);
      expect(views.map((match) => match.kos.length), `seed ${seed}`).toEqual(expected.map((match) => match.kos.length));
      expect(views.slice(1).map(facts), `seed ${seed}`).toEqual(expected.slice(1).map(facts));

      // Asking again does nothing, and the replaced run is not listened to any more.
      expect(w.supersede(runId)).toEqual([]);
      expect(w.observe([observe("go", ghostAt + 500, {})], "live")).toEqual([]);
      expect(w.views().length).toBe(games.length);
    }
  });
});
