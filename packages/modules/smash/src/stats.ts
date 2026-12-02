/**
 * The stats page, worked out from every match as it is shown (`view.ts`).
 *
 * One plain function over all the games, oldest first. Nothing here is
 * stored: a correction, a newly named nickname or a detector run replacing
 * another changes the matches, and the next reading of the stats follows.
 * Ratings in particular cannot be patched: a fix to an old game changes
 * every rating after it, so they are always replayed from the first game.
 *
 * What counts:
 *
 * - A game counts once it has ended, has at least two players and was not
 *   deleted.
 * - Wins, losses, placements, head-to-head, characters, stages and duos
 *   need a known result (a place for every player).
 * - A rating needs, on top of that, every player to be someone we know: a
 *   game with a "who is this?" in it is rated once the question is answered.
 */
import { Timestamp, type Id, type KnownPlayer } from "@smash-clips/core";
import { ordinal, rate, rating, type Rating } from "openskill";
import type { PlayerStats, SmashMatch, SmashPlayer, SmashStats } from "./model.ts";

export interface StatsGame {
  readonly match: SmashMatch;
  /** When the match's session started, ISO 8601. Orders games across nights. */
  readonly sessionStartedAt: string;
}

/** True for a game the stats count at all. */
export const countsForStats = (match: SmashMatch): boolean =>
  !match.deleted && match.endedAt !== undefined && match.players.length >= 2;

/** The mode a game is counted under. */
const modeOf = (match: SmashMatch): string => match.mode ?? (match.players.length === 2 ? "1v1" : "ffa");

/** The sides of a game: teams in a 2v2, single players otherwise. */
const sidesOf = (match: SmashMatch): ReadonlyArray<ReadonlyArray<SmashPlayer>> => {
  if (modeOf(match) !== "2v2") return match.players.map((player) => [player]);
  const teams = new Map<string, Array<SmashPlayer>>();
  for (const player of match.players) {
    const key = player.team ?? `port:${player.port}`;
    teams.set(key, [...(teams.get(key) ?? []), player]);
  }
  return [...teams.values()];
};

const hasResult = (match: SmashMatch): boolean => match.players.every((player) => player.place !== undefined);

interface Tally {
  games: number;
  oneVsOne: { wins: number; losses: number };
  twoVsTwo: { wins: number; losses: number };
  freeForAll: { games: number; placements: Array<number> };
  kos: number;
  falls: number;
  selfDestructs: number;
  rating?: Rating;
  rated: number;
  history: Array<{ matchId: Id; at: Timestamp; ordinal: number }>;
}

const emptyTally = (): Tally => ({
  games: 0,
  oneVsOne: { wins: 0, losses: 0 },
  twoVsTwo: { wins: 0, losses: 0 },
  freeForAll: { games: 0, placements: [] },
  kos: 0,
  falls: 0,
  selfDestructs: 0,
  rated: 0,
  history: [],
});

const bump = <K>(map: Map<K, number>, key: K, by = 1) => map.set(key, (map.get(key) ?? 0) + by);

/** When a game started on the clock: its session's start plus its place on the session's timeline. */
const startedOnClock = (game: StatsGame): Timestamp => {
  const base = Date.parse(game.sessionStartedAt);
  return Timestamp.make(new Date((Number.isNaN(base) ? 0 : base) + game.match.startedAt * 1000).toISOString());
};

export const computeStats = (games: ReadonlyArray<StatsGame>, players: ReadonlyArray<KnownPlayer>): SmashStats => {
  const counted = games
    .filter((game) => countsForStats(game.match))
    .map((game) => ({ game, at: startedOnClock(game) }))
    .sort((a, b) => a.at.localeCompare(b.at));

  const tallies = new Map<string, Tally>();
  const tallyOf = (playerId: Id): Tally => {
    const tally = tallies.get(playerId) ?? emptyTally();
    tallies.set(playerId, tally);
    return tally;
  };
  const lengths = new Map<string, { games: number; seconds: number }>();
  const headToHead = new Map<string, { a: Id; b: Id; aWins: number; bWins: number }>();
  const characters = new Map<string, { games: number; wins: number; players: Map<string, { games: number; wins: number }> }>();
  const stages = new Map<string, { games: number; winners: Map<string, number> }>();
  const duos = new Map<string, { players: Array<Id>; games: number; wins: number }>();

  for (const { game, at } of counted) {
    const { match } = game;
    const mode = modeOf(match);
    const length = lengths.get(mode) ?? { games: 0, seconds: 0 };
    lengths.set(mode, { games: length.games + 1, seconds: length.seconds + (match.endedAt! - match.startedAt) });
    const decided = hasResult(match);

    for (const player of match.players) {
      const won = player.place === 1;
      if (decided && player.character !== undefined) {
        const entry = characters.get(player.character) ?? { games: 0, wins: 0, players: new Map() };
        entry.games += 1;
        entry.wins += won ? 1 : 0;
        if (player.playerId !== undefined) {
          const own = entry.players.get(player.playerId) ?? { games: 0, wins: 0 };
          entry.players.set(player.playerId, { games: own.games + 1, wins: own.wins + (won ? 1 : 0) });
        }
        characters.set(player.character, entry);
      }
      if (player.playerId === undefined) continue;
      const tally = tallyOf(player.playerId);
      tally.games += 1;
      tally.kos += player.kos ?? 0;
      tally.falls += player.falls ?? 0;
      tally.selfDestructs += player.selfDestructs ?? 0;
      if (!decided) continue;
      if (mode === "1v1") tally.oneVsOne[won ? "wins" : "losses"] += 1;
      else if (mode === "2v2") tally.twoVsTwo[won ? "wins" : "losses"] += 1;
      else {
        tally.freeForAll.games += 1;
        const placements = tally.freeForAll.placements;
        while (placements.length < player.place!) placements.push(0);
        placements[player.place! - 1]! += 1;
      }
    }

    if (match.stage !== undefined) {
      const entry = stages.get(match.stage) ?? { games: 0, winners: new Map<string, number>() };
      entry.games += 1;
      if (decided) {
        for (const player of match.players) {
          if (player.place === 1 && player.playerId !== undefined) bump(entry.winners, player.playerId);
        }
      }
      stages.set(match.stage, entry);
    }
    if (!decided) continue;

    const [first, second] = match.players;
    if (mode === "1v1" && match.players.length === 2 && first?.playerId !== undefined && second?.playerId !== undefined && first.playerId !== second.playerId) {
      const [a, b] = first.playerId < second.playerId ? [first, second] : [second, first];
      const entry = headToHead.get(`${a.playerId}/${b.playerId}`) ?? { a: a.playerId!, b: b.playerId!, aWins: 0, bWins: 0 };
      if (a.place === 1) entry.aWins += 1;
      else if (b.place === 1) entry.bWins += 1;
      headToHead.set(`${a.playerId}/${b.playerId}`, entry);
    }

    const sides = sidesOf(match);
    if (mode === "2v2") {
      for (const side of sides) {
        const ids = side.flatMap((player) => (player.playerId === undefined ? [] : [player.playerId])).sort();
        if (side.length !== 2 || ids.length !== 2 || ids[0] === ids[1]) continue;
        const entry = duos.get(ids.join("/")) ?? { players: ids, games: 0, wins: 0 };
        entry.games += 1;
        entry.wins += side[0]!.place === 1 ? 1 : 0;
        duos.set(ids.join("/"), entry);
      }
    }

    // One rating across every mode: a side per team (or per player), ranked by place.
    const ids = match.players.map((player) => player.playerId);
    if (ids.some((id) => id === undefined) || new Set(ids).size !== ids.length || sides.length < 2) continue;
    const before = sides.map((side) => side.map((player) => tallyOf(player.playerId!).rating ?? rating()));
    const after = rate(before, { rank: sides.map((side) => Math.min(...side.map((player) => player.place!))) });
    sides.forEach((side, sideIndex) =>
      side.forEach((player, index) => {
        const tally = tallyOf(player.playerId!);
        tally.rating = after[sideIndex]![index]!;
        tally.rated += 1;
        tally.history.push({ matchId: match.id, at, ordinal: ordinal(tally.rating) });
      }),
    );
  }

  const names = new Map(players.map((player) => [player.id as string, player.displayName]));
  const playerStats = [...tallies].map(
    ([playerId, tally]): PlayerStats => ({
      playerId: playerId as Id,
      displayName: names.get(playerId) ?? "Unknown player",
      games: tally.games,
      oneVsOne: tally.oneVsOne,
      twoVsTwo: tally.twoVsTwo,
      freeForAll: tally.freeForAll,
      kos: tally.kos,
      falls: tally.falls,
      selfDestructs: tally.selfDestructs,
      ...(tally.rating === undefined
        ? {}
        : {
            rating: {
              mu: tally.rating.mu,
              sigma: tally.rating.sigma,
              ordinal: ordinal(tally.rating),
              games: tally.rated,
              history: tally.history,
            },
          }),
    }),
  );
  playerStats.sort(
    (a, b) =>
      (b.rating?.ordinal ?? -Infinity) - (a.rating?.ordinal ?? -Infinity) || a.displayName.localeCompare(b.displayName),
  );

  const totalGames = counted.length;
  const totalSeconds = [...lengths.values()].reduce((sum, each) => sum + each.seconds, 0);
  return {
    games: totalGames,
    ...(totalGames === 0 ? {} : { averageGameSeconds: totalSeconds / totalGames }),
    byMode: [...lengths]
      .map(([mode, each]) => ({ mode, games: each.games, averageGameSeconds: each.seconds / each.games }))
      .sort((a, b) => b.games - a.games || a.mode.localeCompare(b.mode)),
    players: playerStats,
    headToHead: [...headToHead.values()]
      // `a` is whoever has won more, so the table reads "leader, trailer".
      .map((each) => (each.bWins > each.aWins ? { a: each.b, b: each.a, aWins: each.bWins, bWins: each.aWins } : each))
      .sort((x, y) => y.aWins + y.bWins - (x.aWins + x.bWins) || x.a.localeCompare(y.a) || x.b.localeCompare(y.b)),
    characters: [...characters]
      .map(([character, each]) => ({
        character,
        games: each.games,
        wins: each.wins,
        players: [...each.players]
          .map(([playerId, own]) => ({ playerId: playerId as Id, ...own }))
          .sort((x, y) => y.games - x.games || x.playerId.localeCompare(y.playerId)),
      }))
      .sort((x, y) => y.games - x.games || x.character.localeCompare(y.character)),
    stages: [...stages]
      .map(([stage, each]) => ({
        stage,
        games: each.games,
        winners: [...each.winners]
          .map(([playerId, wins]) => ({ playerId: playerId as Id, wins }))
          .sort((x, y) => y.wins - x.wins || x.playerId.localeCompare(y.playerId)),
      }))
      .sort((x, y) => y.games - x.games || x.stage.localeCompare(y.stage)),
    duos: [...duos.values()].sort((x, y) => y.wins - x.wins || y.games - x.games || x.players.join().localeCompare(y.players.join())),
  };
};
