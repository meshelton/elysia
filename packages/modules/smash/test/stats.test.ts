import { newId } from "@smash-clips/core";
import * as Schema from "effect/Schema";
import { ordinal, rate, rating } from "openskill";
import { describe, expect, it } from "vitest";
import { SmashStats, computeStats, gameObservations, type SmashMatch, type SyntheticGame } from "../src/index.ts";
import { duel, everyone, mk, p, pprct, shelly, szunami, world } from "./support.ts";

const NIGHT = "2026-11-27T20:00:00.000Z";

const play = (games: ReadonlyArray<SyntheticGame>): ReadonlyArray<SmashMatch> => {
  const w = world();
  for (const game of games) w.observe(gameObservations(game));
  return w.views();
};
const stats = (matches: ReadonlyArray<SmashMatch>, sessionStartedAt = NIGHT) =>
  computeStats(matches.map((match) => ({ match, sessionStartedAt })), everyone);

/** A 1v1 the named port wins, one stock each. */
const quick = (start: number, a: string, b: string, winner: 1 | 2, extra: Partial<SyntheticGame> = {}): SyntheticGame => ({
  start,
  end: start + 60,
  stocks: 1,
  stage: "Battlefield",
  players: [p(1, a, "Roy"), p(2, b, "Fox")],
  kos: [{ at: start + 59.5, port: winner === 1 ? 2 : 1, by: winner }],
  ...extra,
});

const ffa = (start: number, order: ReadonlyArray<number>, extra: Partial<SyntheticGame> = {}): SyntheticGame => ({
  start,
  end: start + 120,
  stocks: 1,
  players: [p(1, "shelly", "Roy"), p(2, "szunami", "Mii Brawler"), p(3, "pprct.", "Mii Brawler")],
  // `order` lists the ports from last place to second.
  kos: order.map((port, index) => ({ at: start + 40 + index * 79.5, port, by: order.at(-1) === port ? undefined : order[index + 1] })),
  ...extra,
});

const twos = (start: number, redWins: boolean): SyntheticGame => ({
  start,
  end: start + 100,
  stocks: 1,
  stage: "Smashville",
  players: [p(1, "shelly", "Roy", "red"), p(2, "szunami", "Fox", "blue"), p(3, "pprct.", "Ness", "red"), p(4, "mk", "Kirby", "blue")],
  kos: redWins ? [{ at: start + 50, port: 2, by: 1 }, { at: start + 99.5, port: 4, by: 3 }] : [{ at: start + 50, port: 1, by: 2 }, { at: start + 99.5, port: 3, by: 4 }],
});

describe("stats", () => {
  it("keeps records by mode: 1v1 wins and losses, free-for-all placements, 2v2 team records", () => {
    const result = stats(
      play([quick(100, "shelly", "szunami", 1), quick(300, "shelly", "szunami", 2), quick(500, "shelly", "pprct.", 1), ffa(700, [3, 2]), ffa(900, [1, 3]), twos(1200, true), twos(1400, false), twos(1600, true)]),
    );
    expect(() => Schema.encodeSync(SmashStats)(result)).not.toThrow();
    expect(result.games).toBe(8);
    const of = (id: string) => result.players.find((player) => player.playerId === id)!;
    expect(of(shelly.id)).toMatchObject({ games: 8, oneVsOne: { wins: 2, losses: 1 }, twoVsTwo: { wins: 2, losses: 1 }, freeForAll: { games: 2, placements: [1, 0, 1] } });
    expect(of(szunami.id)).toMatchObject({ oneVsOne: { wins: 1, losses: 1 }, twoVsTwo: { wins: 1, losses: 2 }, freeForAll: { games: 2, placements: [1, 1] } });
    expect(of(pprct.id).freeForAll.placements).toEqual([0, 1, 1]);
    expect(of(mk.id)).toMatchObject({ games: 3, twoVsTwo: { wins: 1, losses: 2 } });
    expect(result.byMode).toEqual([
      { mode: "1v1", games: 3, averageGameSeconds: 60 },
      { mode: "2v2", games: 3, averageGameSeconds: 100 },
      { mode: "ffa", games: 2, averageGameSeconds: 120 },
    ]);
    expect(result.averageGameSeconds).toBeCloseTo((3 * 60 + 3 * 100 + 2 * 120) / 8);
  });

  it("head-to-head, characters, stages, duos and the KO and self-destruct counts", () => {
    const result = stats(
      play([quick(100, "shelly", "szunami", 1), quick(300, "szunami", "shelly", 1), quick(500, "shelly", "szunami", 1, { stage: "Smashville" }), twos(800, true), twos(1000, true), ffa(1300, [3, 2])]),
    );
    expect(result.headToHead).toEqual([expect.objectContaining({ aWins: 2, bWins: 1 })]);
    const [pair] = result.headToHead;
    expect([pair!.a, pair!.b]).toEqual(pair!.a === shelly.id ? [shelly.id, szunami.id] : [szunami.id, shelly.id]);
    expect(pair!.a).toBe(shelly.id);

    const roy = result.characters.find((each) => each.character === "roy")!;
    expect(roy).toMatchObject({ games: 6, wins: 6 });
    expect(roy.players.find((each) => each.playerId === shelly.id)).toEqual({ playerId: shelly.id, games: 5, wins: 5 });
    expect(result.stages.map((each) => [each.stage, each.games])).toEqual([["battlefield", 2], ["smashville", 3]].sort((a, b) => (b[1] as number) - (a[1] as number)));
    expect(result.stages.find((each) => each.stage === "smashville")!.winners[0]).toEqual({ playerId: shelly.id, wins: 3 });
    expect(result.duos).toEqual([
      { players: [shelly.id, pprct.id].sort(), games: 2, wins: 2 },
      { players: [szunami.id, mk.id].sort(), games: 2, wins: 0 },
    ]);
    const of = (id: string) => result.players.find((player) => player.playerId === id)!;
    // Two KOs in the 1v1s she won, one in each 2v2, none in the free-for-all (whose last fall was a self-destruct).
    expect(of(shelly.id)).toMatchObject({ kos: 4, falls: 1 });
    expect(of(szunami.id).selfDestructs).toBe(1);
  });

  it("gives one rating across every mode, as OpenSkill computes it, with its history", () => {
    const matches = play([quick(100, "shelly", "szunami", 1), ffa(400, [3, 2]), twos(700, false)]);
    const result = stats(matches);
    // The same three games by hand.
    let [a, b, c, d] = [rating(), rating(), rating(), rating()];
    [[a], [b]] = rate([[a], [b]], { rank: [1, 2] });
    [[a], [b], [c]] = rate([[a], [b], [c]], { rank: [1, 2, 3] });
    [[a, c], [b, d]] = rate([[a, c], [b, d]], { rank: [2, 1] });
    const of = (id: string) => result.players.find((player) => player.playerId === id)!.rating!;
    expect(of(shelly.id).mu).toBeCloseTo(a!.mu, 10);
    expect(of(shelly.id).ordinal).toBeCloseTo(ordinal(a!), 10);
    expect(of(szunami.id).sigma).toBeCloseTo(b!.sigma, 10);
    expect(of(mk.id)).toMatchObject({ games: 1 });
    expect(of(mk.id).mu).toBeCloseTo(d!.mu, 10);
    expect(of(shelly.id).history.map((each) => each.matchId)).toEqual(matches.map((match) => match.id));
    expect(of(shelly.id).history[0]!.at).toBe("2026-11-27T20:01:40.000Z");
    // Best rating first.
    expect(result.players.map((player) => player.rating!.ordinal)).toEqual([...result.players.map((player) => player.rating!.ordinal)].sort((x, y) => y - x));
  });

  it("orders games across nights by when they were played, not by the order they are given in", () => {
    const first = play([quick(100, "shelly", "szunami", 1)]);
    const second = play([quick(50, "shelly", "szunami", 2)]);
    const games = [
      ...second.map((match) => ({ match, sessionStartedAt: "2026-11-28T20:00:00.000Z" })),
      ...first.map((match) => ({ match, sessionStartedAt: NIGHT })),
    ];
    const history = computeStats(games, everyone).players.find((player) => player.playerId === shelly.id)!.rating!.history;
    expect(history.map((each) => each.matchId)).toEqual([first[0]!.id, second[0]!.id]);
    expect(history[0]!.ordinal).toBeGreaterThan(history[1]!.ordinal);
  });

  it("counts only finished games with two players, and no result where none is known", () => {
    const unfinished = play([{ ...quick(100, "shelly", "szunami", 1), results: false, kos: [] }]);
    const deleted = play([quick(100, "shelly", "szunami", 1)]).map((match) => ({ ...match, deleted: true }));
    const open = play([quick(100, "shelly", "szunami", 1)]).map(({ endedAt: _end, ...match }) => match);
    const result = stats([...unfinished, ...deleted, ...open]);
    expect(result.games).toBe(1);
    expect(result.players.find((player) => player.playerId === shelly.id)).toMatchObject({ games: 1, oneVsOne: { wins: 0, losses: 0 } });
    expect(result.players.every((player) => player.rating === undefined)).toBe(true);
    expect(result.headToHead).toEqual([]);
    expect(stats([])).toMatchObject({ games: 0, players: [], byMode: [] });
    expect(stats([])).not.toHaveProperty("averageGameSeconds");
  });

  it("rates a game with a stranger in it only once the stranger is named, and counts their record then", () => {
    const matches = play([quick(100, "shelly", "newkid", 2)]);
    const before = stats(matches);
    expect(before.players.find((player) => player.playerId === shelly.id)).toMatchObject({ oneVsOne: { wins: 0, losses: 1 } });
    expect(before.players.find((player) => player.playerId === shelly.id)!.rating).toBeUndefined();
    const kid = newId();
    const named = matches.map((match) => ({ ...match, players: match.players.map((player) => (player.port === 2 ? { ...player, playerId: kid } : player)) }));
    const after = computeStats(named.map((match) => ({ match, sessionStartedAt: NIGHT })), [...everyone, { id: kid, displayName: "Kid", onlineNames: [] }]);
    expect(after.players[0]).toMatchObject({ playerId: kid, displayName: "Kid", oneVsOne: { wins: 1, losses: 0 } });
    expect(after.players[0]!.rating!.games).toBe(1);
  });
});
