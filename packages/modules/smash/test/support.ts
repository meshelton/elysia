/** Shared by the Smash module's tests: an in-memory detection, a few known players, and games to play. */
import { makeMemoryDetection, newId, type Id, type KnownPlayer, type Observation } from "@smash-clips/core";
import {
  matchView,
  peopleOf,
  smashDetection,
  type SmashMatch,
  type SyntheticGame,
  type SyntheticPlayer,
} from "../src/index.ts";

export const feedId = newId();

const person = (displayName: string, nicknames: ReadonlyArray<string>): KnownPlayer => ({
  id: newId(),
  displayName,
  userId: `user-${displayName}`,
  onlineNames: nicknames.map((name) => ({ name, moduleId: "smash" })),
});

export const shelly = person("Shelly", ["shelly"]);
export const szunami = person("Sam", ["szunami"]);
export const pprct = person("Pat", ["pprct."]);
export const mk = person("Mika", ["mk", "mika!"]);
export const everyone = [shelly, szunami, pprct, mk];
export const people = peopleOf(everyone);
export const knownNames = people.names;

export const world = () => {
  const sessionId = newId();
  const memory = makeMemoryDetection(smashDetection, { sessionId, makeId: newId });
  const observe = (observations: ReadonlyArray<Observation>, runId = "live") =>
    memory.observe({ runId, feedId, observations, knownNames });
  /** Every match as shown, in order of start. Matches no run still counts for are left out. */
  const views = (): ReadonlyArray<SmashMatch> =>
    memory
      .matchIds()
      .flatMap((matchId) => {
        const view = matchView(memory.state(matchId), people);
        return view === undefined ? [] : [view];
      })
      .sort((a, b) => a.startedAt - b.startedAt);
  return { ...memory, sessionId, observe, views };
};

export const p = (port: number, name: string, character: string, colour?: SyntheticPlayer["colour"]): SyntheticPlayer => ({
  port,
  name,
  character,
  ...(colour === undefined ? {} : { colour }),
});

/** A two-stock 1v1 that shelly (port 1) wins 2-1. */
export const duel = (start: number, overrides: Partial<SyntheticGame> = {}): SyntheticGame => ({
  start,
  end: start + 95,
  stage: "Battlefield",
  stocks: 2,
  players: [p(1, "shelly", "Roy"), p(2, "szunami", "Mii Brawler")],
  kos: [
    { at: start + 30, port: 2, by: 1, percent: 132 },
    { at: start + 61, port: 1, by: 2, percent: 98 },
    { at: start + 94.5, port: 2, by: 1, percent: 140 },
  ],
  ...overrides,
});

/** What a match says, without its times and ids: the facts that must survive noise. */
export const facts = (match: SmashMatch) => ({
  mode: match.mode,
  stage: match.stage,
  ended: match.endedAt !== undefined,
  players: match.players.map((player) => ({
    port: player.port,
    playerId: player.playerId,
    name: player.name,
    character: player.character,
    place: player.place,
    falls: player.falls,
    team: player.team,
  })),
});

export const idOf = (match: SmashMatch | undefined): Id => match!.id;
