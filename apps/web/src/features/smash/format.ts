/**
 * Plain functions the Smash pages use to turn matches and stats into words,
 * and the "fix this match" form into the correction it sends. No React
 * here, so they are tested directly.
 */
import type { Id } from "@smash-clips/core";
import {
  MODE_NAMES,
  fighterName,
  playerLabel,
  slug,
  stageName,
  type SmashCorrection,
  type SmashMatch,
  type SmashPlayer,
  type SmashStats,
} from "@smash-clips/module-smash";
import { formatTime } from "../viewer/time.ts";

/** `1st`, `2nd`, `3rd`, `4th`… */
export const ordinalWord = (place: number): string => {
  const tens = place % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : (["th", "st", "nd", "rd"][place % 10] ?? "th");
  return `${place}${suffix}`;
};

export const modeName = (mode: string | undefined): string => (mode === undefined ? "Mode unknown" : (MODE_NAMES[mode] ?? mode));

/** A match's heading after "Game n": mode, stage, where it starts and how long it ran. */
export const gameSummary = (match: SmashMatch): string =>
  [
    modeName(match.mode),
    ...(match.stage === undefined ? [] : [stageName(match.stage)]),
    `starts ${formatTime(match.startedAt, false)}`,
    match.endedAt === undefined ? "in progress" : `${formatTime(match.endedAt - match.startedAt, false)} long`,
  ].join(" · ");

const listOf = (names: ReadonlyArray<string>): string =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** Who won, in a sentence. */
export const resultLine = (match: SmashMatch): string => {
  if (match.players.length === 0) return "No players were read for this game.";
  if (match.endedAt === undefined) return "Still being played.";
  const winners = match.players.filter((player) => player.place === 1);
  if (winners.length === 0) return "No winner recorded.";
  return `${listOf(winners.map(playerLabel))} won.`;
};

/** `2 of 3 stocks left`, or a dash when the stock count was never read. */
export const stocksText = (player: SmashPlayer): string =>
  player.startingStocks === undefined || player.stocksLeft === undefined
    ? "—"
    : `${player.stocksLeft} of ${player.startingStocks} stock${player.startingStocks === 1 ? "" : "s"} left`;

/** One KO as a line: when, who got whom, at what damage, and how sure we are. */
export const koLine = (match: SmashMatch, ko: SmashMatch["kos"][number]): string => {
  const playerOn = (port: number) => match.players.find((player) => player.port === port);
  const name = (port: number) => {
    const player = playerOn(port);
    return player === undefined ? `Player ${port}` : playerLabel(player);
  };
  const what = ko.byPort === undefined ? `${name(ko.port)} lost a stock` : `${name(ko.byPort)} KO'd ${name(ko.port)}`;
  const notes = [
    ...(ko.percent === undefined ? [] : [`at ${Math.round(ko.percent)}%`]),
    ...(ko.credit === "assumed" ? ["or a self-destruct"] : []),
    ...(ko.inferred === true ? ["worked out from the stock count"] : []),
  ];
  return `${formatTime(ko.at, false)} ${what}${notes.length === 0 ? "" : ` (${notes.join(", ")})`}`;
};

/** Where a KO sits along its game, in percent of the game's length. A game still going has no length to place it on. */
export const koPosition = (match: SmashMatch, at: number): number => {
  const length = (match.endedAt ?? at) - match.startedAt;
  return length > 0 ? Math.min(100, Math.max(0, ((at - match.startedAt) / length) * 100)) : 0;
};

/** `3–1` */
export const recordText = (record: { readonly wins: number; readonly losses: number }): string => `${record.wins}–${record.losses}`;

/** `1st ×2, 3rd ×1`, or a dash for someone who has played no free-for-all with a result. */
export const placementsText = (placements: ReadonlyArray<number>): string => {
  const parts = placements.flatMap((count, index) => (count > 0 ? [`${ordinalWord(index + 1)} ×${count}`] : []));
  return parts.length === 0 ? "—" : parts.join(", ");
};

/** A rating as the table shows it: the cautious number the table is ordered by. */
export const ratingText = (rating: { readonly ordinal: number }): string => rating.ordinal.toFixed(1);

/** `2:05` for an average game length. */
export const lengthText = (seconds: number): string => formatTime(seconds, false);

/** `62%`, or a dash when nothing was played. */
export const winRate = (wins: number, games: number): string => (games === 0 ? "—" : `${Math.round((wins / games) * 100)}%`);

/** The points of a sparkline for a rating's history, in a box of the given size. Empty for fewer than two games. */
export const sparkline = (values: ReadonlyArray<number>, width: number, height: number): string => {
  if (values.length < 2) return "";
  const low = Math.min(...values);
  const span = Math.max(...values) - low || 1;
  return values
    .map((value, index) => `${((index / (values.length - 1)) * width).toFixed(1)},${(height - ((value - low) / span) * height).toFixed(1)}`)
    .join(" ");
};

export const nameOf = (stats: SmashStats, playerId: Id): string =>
  stats.players.find((player) => player.playerId === playerId)?.displayName ?? "Unknown player";

/** `1:23.4` or `83.4` as seconds; undefined for anything else. */
export const parseTime = (text: string): number | undefined => {
  const match = /^\s*(?:(\d+):)?(?:(\d+):)?(\d+(?:\.\d+)?)\s*$/.exec(text);
  if (!match) return undefined;
  const [, first, second, last] = match;
  const parts = [first, second, last].filter((part): part is string => part !== undefined).map(Number);
  const seconds = parts.reduce((total, part) => total * 60 + part, 0);
  return Number.isFinite(seconds) ? seconds : undefined;
};

/** Who a port's player is, as the form's select holds it: a player's id, a guest, or "leave it to the nickname". */
export const AS_READ = "as-read";
export const GUEST = "guest";

export interface FixRow {
  readonly port: number;
  /** A player's id, `GUEST`, or `AS_READ`. */
  readonly who: string;
  readonly character: string;
  /** `""` for no place, else `"1"`, `"2"`… */
  readonly place: string;
  readonly team: string;
  readonly removed: boolean;
}

export interface FixForm {
  readonly mode: string;
  readonly stage: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly players: ReadonlyArray<FixRow>;
}

const whoOf = (player: SmashPlayer): string => player.playerId ?? (player.guest === true ? GUEST : AS_READ);

export const rowOf = (player: SmashPlayer): FixRow => ({
  port: player.port,
  who: whoOf(player),
  character: player.character === undefined ? "" : fighterName(player.character),
  place: player.place === undefined ? "" : String(player.place),
  team: player.team ?? "",
  removed: false,
});

/** The form as it opens: the match as it is shown now. */
export const formOf = (match: SmashMatch): FixForm => ({
  mode: match.mode ?? "",
  stage: match.stage === undefined ? "" : stageName(match.stage),
  startedAt: formatTime(match.startedAt),
  endedAt: match.endedAt === undefined ? "" : formatTime(match.endedAt),
  players: match.players.map(rowOf),
});

/** The lowest port number not in the form yet, for "Add a player". Undefined when all eight are taken. */
export const nextPort = (form: FixForm): number | undefined =>
  [1, 2, 3, 4, 5, 6, 7, 8].find((port) => !form.players.some((row) => row.port === port));

export const emptyRow = (port: number): FixRow => ({ port, who: AS_READ, character: "", place: "", team: "", removed: false });

/**
 * What the form changes about the match, as the correction to send: only
 * what differs from the match as shown. Says why when the form cannot be
 * sent as it is.
 */
export const correctionOf = (
  form: FixForm,
  match: SmashMatch,
): { readonly ok: true; readonly correction: SmashCorrection } | { readonly ok: false; readonly reason: string } => {
  const before = formOf(match);
  const correction: {
    -readonly [K in keyof SmashCorrection]: SmashCorrection[K];
  } = {};

  if (form.mode !== before.mode) {
    if (form.mode !== "1v1" && form.mode !== "ffa" && form.mode !== "2v2") return { ok: false, reason: "Pick a mode." };
    correction.mode = form.mode;
  }
  if (slug(form.stage) !== slug(before.stage)) {
    if (slug(form.stage) === "") return { ok: false, reason: "The stage cannot be emptied, only changed." };
    correction.stage = form.stage.trim();
  }
  for (const key of ["startedAt", "endedAt"] as const) {
    if (form[key].trim() === before[key]) continue;
    const seconds = parseTime(form[key]);
    if (seconds === undefined) return { ok: false, reason: `Write the ${key === "startedAt" ? "start" : "end"} as minutes:seconds, like 12:34.5.` };
    correction[key] = seconds;
  }
  const start = correction.startedAt ?? match.startedAt;
  const end = correction.endedAt ?? match.endedAt;
  if (end !== undefined && !(end > start)) return { ok: false, reason: "The game has to end after it starts." };

  const players: Array<NonNullable<SmashCorrection["players"]>[number]> = [];
  for (const row of form.players) {
    const was = before.players.find((each) => each.port === row.port);
    if (row.removed) {
      // A row that was added and removed again was never there.
      if (was !== undefined) players.push({ port: row.port, removed: true });
      continue;
    }
    const character = slug(row.character) !== slug(was?.character ?? "") ? row.character.trim() : undefined;
    if (character !== undefined && slug(character) === "") return { ok: false, reason: "A character cannot be emptied, only changed." };
    const change = {
      ...(row.who !== (was?.who ?? AS_READ) ? { playerId: row.who === GUEST ? null : (row.who as Id) } : {}),
      ...(character === undefined ? {} : { character }),
      ...(row.team !== (was?.team ?? "") && row.team !== "" ? { team: row.team } : {}),
    };
    if (row.who === AS_READ && was !== undefined && was.who !== AS_READ) {
      return { ok: false, reason: "Pick who this is, or a guest. A name cannot be un-set." };
    }
    if (was === undefined || Object.keys(change).length > 0) players.push({ port: row.port, ...change });
  }
  if (players.length > 0) correction.players = players;

  const kept = form.players.filter((row) => !row.removed);
  const placesChanged =
    kept.some((row) => row.place !== (before.players.find((each) => each.port === row.port)?.place ?? "")) ||
    // Removing or adding a player changes who the places are among.
    (kept.length !== before.players.length && kept.some((row) => row.place !== ""));
  if (placesChanged) {
    const filled = kept.filter((row) => row.place !== "");
    if (filled.length === 0) correction.places = null;
    else if (filled.length !== kept.length) return { ok: false, reason: "Give every player a place, or none of them." };
    else if (!kept.some((row) => row.place === "1")) return { ok: false, reason: "Somebody has to be 1st." };
    else correction.places = kept.map((row) => ({ port: row.port, place: Number(row.place) }));
  }

  if (Object.keys(correction).length === 0) return { ok: false, reason: "Nothing was changed." };
  return { ok: true, correction };
};
