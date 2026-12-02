/**
 * Measuring: a night's matches as the site shows them, against what is
 * known of that night.
 *
 * What is known comes from two files. The old site's `session.json` has
 * each game's start and end markers (its "start" sits about 3.57 s before
 * the "GO!" call and its "end" about 1.27 s before the "GAME!" call, as
 * measured on the night of 2026-11-30, the only night there is). The
 * by-eye file (`crates/smash-detect/eval/<night>.eyes.json`) has, for every
 * game, who was on which port with which character, and the placements.
 *
 * Nobody wrote down each KO. What is known about KOs is only what the
 * outcome implies: everyone who did not win lost all their stocks, and the
 * winner did not. `kosFit` checks that, and a reference run (the offline
 * pass at five pictures a second, whose KOs were spot-checked by eye) can
 * be given to compare KO by KO.
 *
 * Plain functions over plain data, so the same comparison serves the
 * server's evaluation on Postgres and the end-to-end run in a browser.
 */
import type { SmashMatch } from "./model.ts";
import { slug } from "./names.ts";

/** The old site's start marker to the "GO!" call, and its end marker to the "GAME!" call, in seconds. */
export const MARKER_TO_GO = 3.57;
export const MARKER_TO_GAME = 1.27;

export interface TruthGame {
  /** Counting from 1, as the old site lists them. */
  readonly number: number;
  /** "GO!" and "GAME!", in seconds on the recording's timeline (from the markers, so good to about a second). */
  readonly start: number;
  readonly end: number;
  /** In port order. */
  readonly players: ReadonlyArray<{ readonly name: string; readonly character: string }>;
  /** In port order; 1 is the winner. */
  readonly places: ReadonlyArray<number>;
  /** False when nobody called the results panels up: the winner is known, the screen never showed the placements. */
  readonly resultsShown: boolean;
}

const asArray = (value: unknown): ReadonlyArray<any> => (Array.isArray(value) ? value : []);

/** The night's games from `session.json` and the by-eye file, as parsed JSON. */
export const truthOf = (session: unknown, eyes: unknown): ReadonlyArray<TruthGame> => {
  const listed = asArray((session as any)?.games);
  const seen = asArray((eyes as any)?.games);
  return listed.map((game, index) => ({
    number: index + 1,
    start: Number(game.start) + MARKER_TO_GO,
    end: Number(game.end) + MARKER_TO_GAME,
    players: asArray(seen[index]?.ports).map((port) => ({ name: String(port[0]), character: slug(String(port[1])) })),
    places: asArray(seen[index]?.places).map(Number),
    resultsShown: seen[index]?.results_shown === true,
  }));
};

export interface CompareOptions {
  /** Only the games that start in this stretch of the recording. */
  readonly from?: number;
  readonly to?: number;
  /** Where the recording's time zero sits on the session's timeline: added to the truth's times before comparing. */
  readonly offset?: number;
  /** A match starting within this of a game's "GO!" is that game. Default 15 s. */
  readonly sameStart?: number;
  /** Another reading of the same night to compare KOs with, one by one (same timeline as `matches`). */
  readonly reference?: ReadonlyArray<SmashMatch>;
}

export interface GameComparison {
  readonly game: TruthGame;
  readonly match: SmashMatch | undefined;
  /** Shown minus known, in seconds. */
  readonly startDiff?: number;
  readonly endDiff?: number;
  readonly mode: boolean;
  /** Ports whose nickname, and whose character, is the known one. */
  readonly names: number;
  readonly characters: number;
  /** Ports the site put a person to. */
  readonly identified: number;
  readonly ports: number;
  /** The player shown in first place is the known winner; undefined when the site shows no winner. */
  readonly winner: boolean | undefined;
  /** Every placement shown is the known one; undefined when none is shown. */
  readonly places: boolean | undefined;
  readonly resultsRead: boolean;
  /** KOs shown per port, in port order, and how many of them were inferred from a stock count. */
  readonly kos: ReadonlyArray<number>;
  readonly inferredKos: number;
  /** The KOs agree with the outcome: the winner has stocks left and nobody else has. */
  readonly kosFit: boolean | undefined;
  /** Against the reference: KOs of the same port within 3 s of one of its, missing, and extra. */
  readonly kosSame?: number;
  readonly kosMissing?: number;
  readonly kosExtra?: number;
  /** The largest time difference among the KOs that are the same, in seconds. */
  readonly kosWorstTiming?: number;
}

export interface NightComparison {
  readonly games: ReadonlyArray<GameComparison>;
  /** Matches shown that are no known game (deleted ones are not counted). */
  readonly extra: ReadonlyArray<SmashMatch>;
  readonly summary: {
    readonly known: number;
    readonly found: number;
    readonly extra: number;
    readonly ended: number;
    readonly startWithin1s: number;
    readonly endWithin2s: number;
    readonly worstStart: number;
    readonly worstEnd: number;
    readonly mode: number;
    readonly ports: number;
    readonly names: number;
    readonly characters: number;
    readonly identified: number;
    readonly winnerShown: number;
    readonly winnerRight: number;
    readonly placesShown: number;
    readonly placesRight: number;
    readonly resultsKnown: number;
    readonly resultsRead: number;
    readonly kos: number;
    readonly inferredKos: number;
    readonly kosFit: number;
    readonly kosSame?: number;
    readonly kosMissing?: number;
    readonly kosExtra?: number;
  };
}

const modeOfCount = (players: number): string => (players === 2 ? "1v1" : "ffa");

/** KO lists compared: each of `ours` goes with the nearest unused one of `theirs` for the same port within three seconds. */
const compareKos = (ours: SmashMatch["kos"], theirs: SmashMatch["kos"]) => {
  const unused = [...theirs];
  let same = 0;
  let worst = 0;
  for (const ko of ours) {
    let best = -1;
    for (const [index, other] of unused.entries()) {
      if (other.port !== ko.port || Math.abs(other.at - ko.at) > 3) continue;
      if (best < 0 || Math.abs(other.at - ko.at) < Math.abs(unused[best]!.at - ko.at)) best = index;
    }
    if (best < 0) continue;
    same += 1;
    worst = Math.max(worst, Math.abs(unused[best]!.at - ko.at));
    unused.splice(best, 1);
  }
  return { same, missing: unused.length, extra: ours.length - same, worst };
};

/** Compare what the site shows with what is known. */
export const compareNight = (
  matches: ReadonlyArray<SmashMatch>,
  truth: ReadonlyArray<TruthGame>,
  options: CompareOptions = {},
): NightComparison => {
  const offset = options.offset ?? 0;
  const sameStart = options.sameStart ?? 15;
  const wanted = truth.filter(
    (game) => (options.from === undefined || game.start >= options.from) && (options.to === undefined || game.start <= options.to),
  );
  const shown = matches.filter((match) => !match.deleted);
  const taken = new Set<string>();
  const nearest = (list: ReadonlyArray<SmashMatch>, at: number, used?: Set<string>): SmashMatch | undefined => {
    let best: SmashMatch | undefined;
    for (const match of list) {
      if (used?.has(match.id) || Math.abs(match.startedAt - at) > sameStart) continue;
      if (best === undefined || Math.abs(match.startedAt - at) < Math.abs(best.startedAt - at)) best = match;
    }
    return best;
  };

  const games = wanted.map((game): GameComparison => {
    const start = game.start + offset;
    const end = game.end + offset;
    const match = nearest(shown, start, taken);
    const ports = game.players.length;
    if (match === undefined) {
      return {
        game, match, mode: false, names: 0, characters: 0, identified: 0, ports,
        winner: undefined, places: undefined, resultsRead: false, kos: [], inferredKos: 0, kosFit: undefined,
      };
    }
    taken.add(match.id);
    const byPort = new Map(match.players.map((player) => [player.port, player]));
    const names = game.players.filter((known, index) => byPort.get(index + 1)?.name?.toLowerCase() === known.name.toLowerCase()).length;
    const characters = game.players.filter((known, index) => byPort.get(index + 1)?.character === known.character).length;
    const identified = game.players.filter((_known, index) => byPort.get(index + 1)?.playerId !== undefined).length;
    const shownPlaces = game.players.map((_known, index) => byPort.get(index + 1)?.place);
    const anyPlace = shownPlaces.some((place) => place !== undefined);
    const winners = match.players.filter((player) => player.place === 1).map((player) => player.port);
    const knownWinner = game.places.indexOf(1) + 1;
    const kos = game.players.map((_known, index) => match.kos.filter((ko) => ko.port === index + 1).length);
    const starting = game.players.map((_known, index) => byPort.get(index + 1)?.startingStocks);
    const kosFit = starting.some((stocks) => stocks === undefined)
      ? undefined
      : game.players.every((_known, index) => (index + 1 === knownWinner ? kos[index]! < starting[index]! : kos[index] === starting[index]));
    const reference = options.reference === undefined ? undefined : nearest(options.reference.filter((each) => !each.deleted), start);
    const against = reference === undefined ? undefined : compareKos(match.kos, reference.kos);
    return {
      game,
      match,
      startDiff: match.startedAt - start,
      ...(match.endedAt === undefined ? {} : { endDiff: match.endedAt - end }),
      mode: match.mode === modeOfCount(ports) && match.players.length === ports,
      names,
      characters,
      identified,
      ports,
      winner: winners.length === 0 ? undefined : winners.length === 1 && winners[0] === knownWinner,
      places: anyPlace ? shownPlaces.every((place, index) => place === game.places[index]) : undefined,
      resultsRead: match.resultsRead,
      kos,
      inferredKos: match.kos.filter((ko) => ko.inferred === true).length,
      kosFit,
      ...(against === undefined
        ? {}
        : { kosSame: against.same, kosMissing: against.missing, kosExtra: against.extra, kosWorstTiming: against.worst }),
    };
  });

  const from = options.from === undefined ? -Infinity : options.from + offset - sameStart;
  const to = options.to === undefined ? Infinity : options.to + offset + sameStart;
  const extra = shown.filter((match) => !taken.has(match.id) && match.startedAt >= from && match.startedAt <= to);
  const found = games.filter((each) => each.match !== undefined);
  const count = (test: (each: GameComparison) => boolean): number => found.filter(test).length;
  const sum = (value: (each: GameComparison) => number): number => found.reduce((total, each) => total + value(each), 0);
  const worst = (value: (each: GameComparison) => number | undefined): number =>
    found.reduce((most, each) => Math.max(most, Math.abs(value(each) ?? 0)), 0);
  const referenced = options.reference !== undefined;
  return {
    games,
    extra,
    summary: {
      known: games.length,
      found: found.length,
      extra: extra.length,
      ended: count((each) => each.endDiff !== undefined),
      startWithin1s: count((each) => Math.abs(each.startDiff!) <= 1),
      endWithin2s: count((each) => each.endDiff !== undefined && Math.abs(each.endDiff) <= 2),
      worstStart: worst((each) => each.startDiff),
      worstEnd: worst((each) => each.endDiff),
      mode: count((each) => each.mode),
      ports: sum((each) => each.ports),
      names: sum((each) => each.names),
      characters: sum((each) => each.characters),
      identified: sum((each) => each.identified),
      winnerShown: count((each) => each.winner !== undefined),
      winnerRight: count((each) => each.winner === true),
      placesShown: count((each) => each.places !== undefined),
      placesRight: count((each) => each.places === true),
      resultsKnown: count((each) => each.game.resultsShown),
      resultsRead: count((each) => each.resultsRead),
      kos: sum((each) => each.kos.reduce((a, b) => a + b, 0)),
      inferredKos: sum((each) => each.inferredKos),
      kosFit: count((each) => each.kosFit === true),
      ...(referenced
        ? { kosSame: sum((each) => each.kosSame ?? 0), kosMissing: sum((each) => each.kosMissing ?? 0), kosExtra: sum((each) => each.kosExtra ?? 0) }
        : {}),
    },
  };
};

const signed = (value: number | undefined): string => (value === undefined ? "    -" : `${value >= 0 ? "+" : ""}${value.toFixed(2)}`.padStart(6));
const mark = (value: boolean | undefined): string => (value === undefined ? "-" : value ? "yes" : "NO");

/** The comparison as text: a line per game and the totals. */
export const reportNight = (title: string, night: NightComparison): string => {
  const lines = [title, "  game  start    end  mode  names chars  winner places results  KOs (inferred) fit"];
  for (const each of night.games) {
    if (each.match === undefined) {
      lines.push(`  ${String(each.game.number).padStart(4)}  NOT FOUND (known ${each.game.start.toFixed(1)} to ${each.game.end.toFixed(1)})`);
      continue;
    }
    lines.push(
      [
        `  ${String(each.game.number).padStart(4)}`,
        signed(each.startDiff),
        signed(each.endDiff),
        mark(each.mode).padStart(4),
        `${each.names}/${each.ports}`.padStart(6),
        `${each.characters}/${each.ports}`.padStart(5),
        mark(each.winner).padStart(7),
        mark(each.places).padStart(6),
        (each.resultsRead ? "read" : each.game.resultsShown ? "MISSED" : "none").padStart(7),
        ` ${each.kos.join("+")} (${each.inferredKos})`.padEnd(14),
        mark(each.kosFit),
        each.kosSame === undefined ? "" : ` vs reference: ${each.kosSame} same, ${each.kosMissing} missing, ${each.kosExtra} extra, worst ${each.kosWorstTiming!.toFixed(1)} s`,
      ].join(" "),
    );
  }
  for (const match of night.extra) lines.push(`  EXTRA match at ${match.startedAt.toFixed(1)} (${match.players.length} players)`);
  const s = night.summary;
  lines.push(
    `  games found ${s.found}/${s.known}, extra ${s.extra}, ended ${s.ended}`,
    `  start within 1 s: ${s.startWithin1s}/${s.found} (worst ${s.worstStart.toFixed(2)} s); end within 2 s: ${s.endWithin2s}/${s.found} (worst ${s.worstEnd.toFixed(2)} s)`,
    `  mode ${s.mode}/${s.found}; nicknames ${s.names}/${s.ports}; characters ${s.characters}/${s.ports}; put to a person ${s.identified}/${s.ports}`,
    `  winner shown ${s.winnerShown}/${s.found}, right ${s.winnerRight}; placements shown ${s.placesShown}, right ${s.placesRight}; results screen read ${s.resultsRead} of ${s.resultsKnown} shown`,
    `  KOs ${s.kos} (${s.inferredKos} inferred from stock counts); KO lists that fit the outcome ${s.kosFit}/${s.found}` +
      (s.kosSame === undefined ? "" : `; against the reference: ${s.kosSame} same, ${s.kosMissing} missing, ${s.kosExtra} extra`),
  );
  return lines.join("\n");
};
