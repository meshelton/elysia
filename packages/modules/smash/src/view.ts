/**
 * A match as it is shown, from the fold of its stream (`state.ts`).
 *
 * Three layers, each winning over the one before:
 *
 * 1. what the current detector run read during the game;
 * 2. the results screen ("the results screen always wins"): who played,
 *    their characters, placements and totals;
 * 3. a person's corrections.
 *
 * Who a nickname belongs to is decided here, when the match is shown, from
 * the nicknames known today. Answering a "who is this?" therefore names the
 * player in every game the nickname appears in, old ones included.
 */
import { MANUAL_RUN, correctedTimes, type Id, type KnownPlayer } from "@smash-clips/core";
import { fighterName } from "./characters.ts";
import { creditKos, modeOfPorts, placesFromKos } from "./derive.ts";
import type { SmashMatch, SmashPlayer, UnknownName } from "./model.ts";
import { matchName, tidyName, type KnownName } from "./names.ts";
import { currentRun, type SmashMatchState } from "./state.ts";

export const SMASH_MODULE_ID = "smash";

/** The players and nicknames a view is built with. */
export interface People {
  readonly byId: ReadonlyMap<string, KnownPlayer>;
  /** Smash nicknames of players that have not been merged away. */
  readonly names: ReadonlyArray<KnownName>;
  /** The player that stands for this one today: itself, or the one it was merged into. */
  readonly standsFor: (playerId: Id) => Id;
}

export const peopleOf = (players: ReadonlyArray<KnownPlayer>): People => {
  const byId = new Map<string, KnownPlayer>(players.map((player) => [player.id, player]));
  const standsFor = (playerId: Id): Id => {
    let id = playerId;
    // Merges may chain. The bound keeps a loop in bad data from hanging the page.
    for (let hops = 0; hops < 8; hops++) {
      const into = byId.get(id)?.mergedInto;
      if (into === undefined) break;
      id = into;
    }
    return id;
  };
  const names = players
    .filter((player) => player.mergedInto === undefined)
    .flatMap((player) =>
      player.onlineNames.filter((each) => each.moduleId === SMASH_MODULE_ID).map((each) => ({ name: each.name, playerId: player.id })),
    );
  return { byId, names, standsFor };
};

export const noPeople: People = peopleOf([]);

/** The view of a match, or undefined when no run that still counts has found it. */
export const matchView = (state: SmashMatchState, people: People = noPeople): SmashMatch | undefined => {
  const run = currentRun(state);
  if (run === undefined || state.matchId === undefined || state.sessionId === undefined) return undefined;
  const fixes = state.corrections;
  const results = run.results;
  const panels = new Map((results?.players ?? []).map((panel) => [panel.port, panel]));
  const notes: Array<string> = [];

  // Who played: the results screen's list if there is one, else the meters'; then a person's additions and removals.
  const read = Object.values(run.ports).map((port) => port.port);
  const portNumbers = new Set<number>(results === undefined ? read : panels.keys());
  if (results !== undefined) {
    for (const port of read) {
      if (!panels.has(port)) notes.push(`Port ${port} was read during the game but is not on the results screen.`);
    }
  }
  for (const [key, fix] of Object.entries(fixes.ports)) {
    if (fix.removed === true) portNumbers.delete(Number(key));
    else portNumbers.add(Number(key));
  }
  const ports = [...portNumbers].sort((a, b) => a - b);

  const resultsSayTeams =
    results !== undefined &&
    results.players.length === 4 &&
    modeOfPorts(results.players.map((panel) => ({ colour: panel.team }))) === "2v2";
  const mode =
    fixes.mode ??
    (resultsSayTeams ? "2v2" : modeOfPorts(ports.map((port) => ({ colour: run.ports[String(port)]?.colour })))) ??
    run.mode;
  const teamOf = (port: number): string | undefined =>
    mode !== "2v2" ? undefined : (fixes.ports[String(port)]?.team ?? panels.get(port)?.team ?? run.ports[String(port)]?.colour);

  const kos = creditKos(
    run.kos.filter((ko) => portNumbers.has(ko.port)),
    run.credits.filter((credit) => portNumbers.has(credit.byPort)),
    ports,
  );
  const times = correctedTimes(run, fixes);

  const places: Readonly<Record<string, number>> | undefined =
    fixes.places === null
      ? undefined
      : fixes.places !== undefined
        ? fixes.places
        : results !== undefined
          ? Object.fromEntries(results.players.map((panel) => [String(panel.port), panel.place]))
          : times.endedAt === undefined
            ? undefined
            : placesFromKos(
                ports.map((port) => ({ port, stocks: run.ports[String(port)]?.stocks, team: teamOf(port) })),
                run.kos,
              );

  const players = ports.map((port): SmashPlayer => {
    const meter = run.ports[String(port)];
    const panel = panels.get(port);
    const fix = fixes.ports[String(port)];
    const name = panel?.name ?? meter?.name;
    if (panel?.character !== undefined && meter?.character !== undefined && panel.character !== meter.character) {
      notes.push(
        `Port ${port}: the results screen shows ${fighterName(panel.character)}; the meter was read as ${fighterName(meter.character)}.`,
      );
    }
    const character = fix?.character ?? panel?.character ?? meter?.character;
    const recorded = panel?.playerId ?? meter?.playerId;
    const playerId =
      fix?.playerId === null
        ? undefined
        : (fix?.playerId ??
          (name === undefined ? undefined : matchName(name, people.names)?.playerId) ??
          (recorded === undefined ? undefined : people.standsFor(recorded)));
    const displayName = playerId === undefined ? undefined : people.byId.get(playerId)?.displayName;
    const fallsSeen = kos.filter((ko) => ko.port === port).length;
    if (panel?.falls !== undefined && run.kos.length > 0 && panel.falls !== fallsSeen) {
      notes.push(`Port ${port}: the results screen counts ${panel.falls} falls; ${fallsSeen} were seen during the game.`);
    }
    const falls = panel?.falls ?? fallsSeen;
    const team = teamOf(port);
    const place = places?.[String(port)];
    return {
      port,
      ...(meter?.colour === undefined ? {} : { colour: meter.colour }),
      ...(team === undefined ? {} : { team }),
      ...(name === undefined ? {} : { name }),
      ...(playerId === undefined ? {} : { playerId }),
      ...(displayName === undefined ? {} : { displayName }),
      ...(fix?.playerId === null ? { guest: true } : {}),
      ...(character === undefined ? {} : { character }),
      ...(meter?.stocks === undefined ? {} : { startingStocks: meter.stocks, stocksLeft: Math.max(0, meter.stocks - falls) }),
      ...(place === undefined ? {} : { place }),
      kos: panel?.kos ?? kos.filter((ko) => ko.byPort === port).length,
      falls,
      ...(panel?.selfDestructs === undefined ? {} : { selfDestructs: panel.selfDestructs }),
      ...(panel?.damageGiven === undefined ? {} : { damageGiven: panel.damageGiven }),
      ...(panel?.damageTaken === undefined ? {} : { damageTaken: panel.damageTaken }),
    };
  });

  const stage = fixes.stage ?? run.stage;
  return {
    id: state.matchId,
    sessionId: state.sessionId,
    ...times,
    ...(mode === undefined ? {} : { mode }),
    ...(stage === undefined ? {} : { stage }),
    ...(run.runId === MANUAL_RUN ? {} : { runId: run.runId }),
    players,
    kos: kos.map((ko) => ({
      at: ko.at,
      port: ko.port,
      ...(ko.byPort === undefined ? {} : { byPort: ko.byPort }),
      ...(ko.credit === undefined ? {} : { credit: ko.credit }),
      ...(ko.stocksLeft === undefined ? {} : { stocksLeft: ko.stocksLeft }),
      ...(ko.percent === undefined ? {} : { percent: ko.percent }),
      ...(ko.inferred === true ? { inferred: true } : {}),
    })),
    resultsRead: results !== undefined,
    corrected: state.corrected,
    deleted: fixes.deleted === true,
    notes,
  };
};

/** What to call a player in a sentence: their name with us, else the nickname on screen, else the port. */
export const playerLabel = (player: Pick<SmashPlayer, "port" | "displayName" | "name">): string =>
  player.displayName ?? player.name ?? `Player ${player.port}`;

/**
 * The "who is this?" queue: nicknames in games that count which belong to
 * nobody, most seen first. Spellings that differ only in case or spacing are
 * one entry, shown as it was read most often. `matches` are oldest first.
 */
export const unknownNames = (matches: ReadonlyArray<SmashMatch>): ReadonlyArray<UnknownName> => {
  const found = new Map<string, { spellings: Map<string, number>; games: number; lastSessionId: Id }>();
  for (const match of matches) {
    if (match.deleted) continue;
    for (const player of match.players) {
      if (player.playerId !== undefined || player.guest === true || player.name === undefined) continue;
      const name = tidyName(player.name);
      if (name === "") continue;
      const key = name.toLowerCase().replace(/\s+/g, "");
      const entry = found.get(key) ?? { spellings: new Map<string, number>(), games: 0, lastSessionId: match.sessionId };
      entry.spellings.set(name, (entry.spellings.get(name) ?? 0) + 1);
      entry.games += 1;
      entry.lastSessionId = match.sessionId;
      found.set(key, entry);
    }
  }
  return [...found.values()]
    .map((entry) => ({
      name: [...entry.spellings].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0],
      games: entry.games,
      lastSessionId: entry.lastSessionId,
    }))
    .sort((a, b) => b.games - a.games || a.name.localeCompare(b.name));
};
