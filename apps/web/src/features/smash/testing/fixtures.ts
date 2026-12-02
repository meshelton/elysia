/**
 * Matches, people and stats for the Smash pages' tests. Made the way real
 * ones are: a described game goes through the synthetic detector and the
 * module's rules, and the pages get the view of the result.
 */
import { makeMemoryDetection, newId, type Id, type KnownPlayer, type Timestamp } from "@smash-clips/core";
import {
  computeStats,
  gameObservations,
  matchView,
  peopleOf,
  smashDetection,
  type SmashMatch,
  type SmashPerson,
  type SmashStats,
  type SyntheticGame,
} from "@smash-clips/module-smash";

const fixed = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as Id;

export const SESSION = fixed(1);
const player = (n: number, displayName: string, nicknames: ReadonlyArray<string>, userId?: string): KnownPlayer => ({
  id: fixed(100 + n),
  displayName,
  ...(userId === undefined ? {} : { userId }),
  onlineNames: nicknames.map((name) => ({ name, moduleId: "smash" })),
});
export const shelly = player(1, "Shelly", ["shelly"], "u-shelly");
export const szunami = player(2, "Szunami", ["szunami"], "u-szunami");
export const pprct = player(3, "Pprct", [], "u-pprct");
export const players = [shelly, szunami, pprct];

export const people: ReadonlyArray<SmashPerson> = players.map((each) => ({
  id: each.id,
  displayName: each.displayName,
  hasAccount: true,
  nicknames: each.onlineNames.map((name) => name.name),
}));

/** A 1v1 shelly wins 2-1 on Battlefield, and a three-player free-for-all nobody finished. */
const games: ReadonlyArray<SyntheticGame> = [
  {
    start: 100,
    end: 195,
    stage: "Battlefield",
    stocks: 2,
    players: [
      { port: 1, name: "shelly", character: "Roy" },
      { port: 2, name: "szunami", character: "Mii Brawler" },
    ],
    kos: [
      { at: 130, port: 2, by: 1, percent: 132 },
      { at: 161, port: 1, by: 2, percent: 98 },
      { at: 194.5, port: 2, by: 1, percent: 140 },
    ],
  },
  {
    start: 433.32,
    end: 574.8,
    stage: "Final Destination",
    stocks: 2,
    results: false,
    players: [
      { port: 1, name: "shelly", character: "Roy" },
      { port: 2, name: "szunami", character: "Mii Brawler" },
      { port: 3, name: "pprct.", character: "Mii Brawler" },
    ],
    kos: [{ at: 480, port: 3, by: 1, percent: 121 }],
  },
];

const build = (): ReadonlyArray<SmashMatch> => {
  let next = 10;
  const memory = makeMemoryDetection(smashDetection, { sessionId: SESSION, makeId: () => fixed(next++) });
  const known = peopleOf(players);
  memory.observe({ runId: "live", feedId: newId(), observations: games.flatMap(gameObservations), knownNames: known.names });
  return memory.matchIds().map((matchId) => matchView(memory.state(matchId), known)!);
};

export const matches = build();
export const [duel, freeForAll] = matches as [SmashMatch, SmashMatch];

export const stats: SmashStats = computeStats(
  matches.map((match) => ({ match, sessionStartedAt: "2026-11-27T20:00:00.000Z" as Timestamp })),
  players,
);
