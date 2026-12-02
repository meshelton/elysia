/**
 * A stand-in for the detector: the observations a careful detector would
 * send for a game that is described in a few lines. Used by the tests of
 * the rules and by the seed (`apps/server/src/seed/smashNight.ts`) until
 * there is real footage. It follows `observations.ts` to the letter, so it
 * also serves as that spec by example.
 */
import type { Observation } from "@smash-clips/core";
import { placesFromKos } from "./derive.ts";
import { observe, type Meter, type MeterColour, type ResultsPlayer } from "./observations.ts";

export interface SyntheticPlayer {
  readonly port: number;
  /** The Switch nickname in the meter. */
  readonly name: string;
  /** A fighter's name or id. */
  readonly character: string;
  /** Defaults to the port's own colour. Give team mates the same colour for a 2v2. */
  readonly colour?: MeterColour;
}

export interface SyntheticGame {
  /** "GO!", in seconds on the feed's timeline. */
  readonly start: number;
  /** "GAME!". */
  readonly end: number;
  readonly stage?: string;
  /** Stocks each. Default 3. */
  readonly stocks?: number;
  readonly players: ReadonlyArray<SyntheticPlayer>;
  /** Stocks lost, in time order. Without `by` it is a self-destruct. */
  readonly kos: ReadonlyArray<{ readonly at: number; readonly port: number; readonly by?: number; readonly percent?: number }>;
  /** False: the results screen was never read (the players skipped it, or the recording stopped). Default true. */
  readonly results?: boolean;
}

const PORT_COLOURS: ReadonlyArray<MeterColour> = ["red", "blue", "yellow", "green"];

const colourOf = (player: SyntheticPlayer): MeterColour => player.colour ?? PORT_COLOURS[(player.port - 1) % 4]!;

/** True when the colours pair up, which is how a team battle looks. */
const isTeams = (players: ReadonlyArray<SyntheticPlayer>): boolean => {
  const counts = new Map<string, number>();
  for (const player of players) counts.set(colourOf(player), (counts.get(colourOf(player)) ?? 0) + 1);
  return players.length === 4 && counts.size === 2 && [...counts.values()].every((count) => count === 2);
};

/** The results screen for a game, or undefined when the KOs do not say who won. */
export const syntheticResults = (game: SyntheticGame): ReadonlyArray<ResultsPlayer> | undefined => {
  const stocks = game.stocks ?? 3;
  const teams = isTeams(game.players);
  const places = placesFromKos(
    game.players.map((player) => ({ port: player.port, stocks, team: teams ? colourOf(player) : undefined })),
    game.kos,
  );
  if (places === undefined) return undefined;
  return game.players.map((player) => ({
    port: player.port,
    place: places[String(player.port)]!,
    name: player.name,
    character: player.character,
    ...(teams ? { team: colourOf(player) } : {}),
    kos: game.kos.filter((ko) => ko.by === player.port).length,
    falls: game.kos.filter((ko) => ko.port === player.port).length,
    selfDestructs: game.kos.filter((ko) => ko.port === player.port && ko.by === undefined).length,
  }));
};

/**
 * Everything a detector would report for one game, in time order: the
 * meters at the countdown, "GO!", the stage, each KO with its credit and
 * the stock counts after it, "GAME!", the results screen.
 */
export const gameObservations = (game: SyntheticGame): ReadonlyArray<Observation> => {
  const stocks = game.stocks ?? 3;
  const left = new Map(game.players.map((player) => [player.port, stocks]));
  const meters = (percent?: (port: number) => number): ReadonlyArray<Meter> =>
    game.players.map((player) => ({
      port: player.port,
      colour: colourOf(player),
      name: player.name,
      character: player.character,
      stocks: left.get(player.port)!,
      ...(percent === undefined ? {} : { percent: percent(player.port) }),
    }));
  const out: Array<Observation> = [
    observe("screen", Math.max(0, game.start - 12), { state: "loading" }),
    observe("hud", Math.max(0, game.start - 3), { meters: meters() }),
    observe("screen", Math.max(0, game.start - 3), { state: "in-game" }),
    observe("go", game.start, {}),
  ];
  if (game.stage !== undefined) out.push(observe("stage", game.start + 1, { stage: game.stage }));
  // The meters change all the time as damage goes up; a detector reports that a few times a minute at least.
  const ticks = Array.from({ length: Math.max(0, Math.floor((game.end - game.start - 12) / 12)) }, (_, index) => game.start + 9 + index * 12);
  const kos = [...game.kos].sort((a, b) => a.at - b.at);
  const tick = (until: number) => {
    while (ticks.length > 0 && ticks[0]! < until) {
      const at = ticks.shift()!;
      out.push(observe("hud", at, { meters: meters((port) => (Math.floor(at) * 7 + port * 31) % 140) }));
    }
  };
  for (const ko of kos) {
    tick(ko.at);
    left.set(ko.port, Math.max(0, (left.get(ko.port) ?? 0) - 1));
    out.push(
      observe("ko", ko.at, {
        port: ko.port,
        stocks: left.get(ko.port)!,
        ...(ko.percent === undefined ? {} : { percent: ko.percent }),
      }),
    );
    if (ko.by !== undefined) out.push(observe("ko-credit", ko.at + 0.2, { port: ko.by, victimPort: ko.port }));
    out.push(observe("hud", ko.at + 0.6, { meters: meters() }));
  }
  tick(game.end);
  out.push(observe("game-set", game.end, {}));
  const results = game.results === false ? undefined : syntheticResults(game);
  if (results !== undefined) {
    out.push(observe("screen", game.end + 4, { state: "results" }));
    out.push(observe("results", game.end + 12, { players: results }));
  }
  out.push(observe("screen", game.end + 20, { state: "menu" }));
  return out.sort((a, b) => a.at - b.at);
};

/** A small repeatable random number generator (mulberry32), for nights and tests that must come out the same every time. */
export const seededRandom = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/**
 * A plausible game: who loses which stock when, picked at random, until one
 * side is left. `winner` (a port) is never knocked out; in a 2v2 neither is
 * their team mate.
 */
export const playOut = (
  game: Omit<SyntheticGame, "kos" | "end"> & { readonly length: number; readonly winner: number },
  random: () => number,
): SyntheticGame => {
  const stocks = game.stocks ?? 3;
  const teams = isTeams(game.players);
  const sideOf = (player: SyntheticPlayer): string => (teams ? colourOf(player) : String(player.port));
  const winner = game.players.find((player) => player.port === game.winner) ?? game.players[0]!;
  const losers = game.players.filter((player) => sideOf(player) !== sideOf(winner));
  const winners = game.players.filter((player) => sideOf(player) === sideOf(winner));

  // Every loser loses every stock; the winning side loses some, never all of anyone's last.
  const falls: Array<number> = losers.flatMap((player) => Array.from({ length: stocks }, () => player.port));
  for (const player of winners) {
    const lost = Math.floor(random() * stocks);
    for (let index = 0; index < lost; index++) falls.push(player.port);
  }
  // Shuffle, then make sure the game's last KO is a loser's last stock.
  for (let index = falls.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [falls[index], falls[other]] = [falls[other]!, falls[index]!];
  }
  const lastLoser = falls.findLastIndex((port) => losers.some((player) => player.port === port));
  falls.push(...falls.splice(lastLoser, 1));

  const end = game.start + game.length;
  const first = game.start + 15;
  const span = Math.max(1, end - 0.5 - first);
  const kos = falls.map((port, index) => {
    const at = index === falls.length - 1 ? end - 0.5 : first + (span * (index + random() * 0.6)) / falls.length;
    const others = game.players.filter((player) => player.port !== port && sideOf(player) !== sideOf(game.players.find((each) => each.port === port)!));
    // About one stock in eight is a self-destruct.
    const by = random() < 0.125 || others.length === 0 ? undefined : others[Math.floor(random() * others.length)]!.port;
    return { at: Math.round(at * 100) / 100, port, ...(by === undefined ? {} : { by }), percent: Math.round(60 + random() * 110) };
  });
  const { length: _length, winner: _winner, ...rest } = game;
  return { ...rest, end, kos };
};
