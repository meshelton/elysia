/**
 * A believable Smash night, for looking at the site before there is a
 * detector: a generated recording, six games in three modes, and two
 * detector runs over them.
 *
 * Everything goes in by the road real data will take. The session is made
 * with the same commands as any seed (`seedSession.ts`), and the games are
 * reported as observations through `Detection.observe`, by a synthetic
 * detector that follows the observation spec
 * (`packages/modules/smash/src/synthetic.ts`). Nothing writes an event by
 * hand.
 *
 * The night, in order:
 *
 * 1. **The live run** sees the games as a live detector plausibly would:
 *    late on one "GO!", blind to some KOs (the stock counts make up for
 *    them), without the last game's results screen, with one fighter read
 *    wrong, and with a game that was never there.
 * 2. **A person fixes the misread** fighter ("fix this match").
 * 3. **The offline run** sees everything properly and supersedes the live
 *    run. The games keep their ids, so the fix is still there; the game
 *    that never was is gone.
 *
 * Two nicknames are known beforehand (shelly, szunami). The other two
 * (pprct., tk) are left for the "who is this?" queue.
 *
 * Running it again with the same session id changes nothing.
 */
import { Id as IdSchema, newId, type Id, type Observation } from "@smash-clips/core";
import {
  SMASH_MODULE_ID,
  gameObservations,
  observe,
  playOut,
  seededRandom,
  type SyntheticGame,
  type SyntheticPlayer,
} from "@smash-clips/module-smash";
import * as Effect from "effect/Effect";
import { createHash } from "node:crypto";
import { PlayerCommands, SessionCommands, type CommandError } from "../services/Commands.ts";
import { Detection, type DetectionError } from "../services/Detection.ts";
import { MediaStore } from "../services/MediaStore.ts";
import { ReadModels } from "../services/ReadModels.ts";
import { derivedId, seedKey, seedSession, type SeedError } from "./seedSession.ts";

export interface SmashNightOptions {
  /** Give the same id again to repeat harmlessly, or to add the offline run to a night seeded with `stage: "live"`. */
  readonly sessionId?: Id;
  readonly title?: string;
  /** Seconds of recording. The six games are spread over it. Default 600; at least 540. */
  readonly duration?: number;
  /**
   * `live`: the session, the live run and the fix. `offline`: the offline
   * run and the supersession, for a session seeded before. Default: both.
   */
  readonly stage?: "live" | "offline" | "all";
}

/** The people of the seeded night. A player's id and (pretend) login follow from the name, so every seeded night shares them. */
export const SEED_PEOPLE = [
  { displayName: "Shelly", nickname: "shelly", linked: true },
  { displayName: "Szunami", nickname: "szunami", linked: true },
  // Registered, but nobody has said yet that "pprct." is them: a "who is this?".
  { displayName: "Pprct", nickname: "pprct.", linked: false },
] as const;

export const seedUserId = (displayName: string): string => `seed-user:${displayName.toLowerCase()}`;

export const seedPlayerId = (displayName: string): Id => {
  const bytes = createHash("sha256").update(`seed-player/${displayName.toLowerCase()}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return IdSchema.make(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`);
};

const p = (port: number, name: string, character: string, colour?: SyntheticPlayer["colour"]): SyntheticPlayer => ({
  port,
  name,
  character,
  ...(colour === undefined ? {} : { colour }),
});

/** The six games as they really went, spread over a recording of `duration` seconds. */
export const smashNightGames = (duration: number): ReadonlyArray<SyntheticGame> => {
  const random = seededRandom(20261201);
  // Seven slots: six games and room after them for the game that never was.
  const slot = duration / 7.2;
  const length = Math.floor(slot - 30);
  const at = (index: number) => Math.round(16 + index * slot);
  const play = (index: number, game: Omit<Parameters<typeof playOut>[0], "start" | "length">) =>
    playOut({ ...game, start: at(index), length }, random);
  const ffaStart = at(2);
  return [
    play(0, { winner: 1, stocks: 2, stage: "Battlefield", players: [p(1, "shelly", "Roy"), p(2, "szunami", "Mii Brawler")] }),
    play(1, { winner: 2, stocks: 2, stage: "Smashville", players: [p(1, "szunami", "Mii Brawler"), p(2, "pprct.", "Mii Brawler")] }),
    // A three-player free-for-all that was quit before anyone was out: no results screen, no winner.
    {
      start: ffaStart,
      end: ffaStart + length,
      stocks: 2,
      stage: "Final Destination",
      results: false,
      players: [p(1, "shelly", "Roy"), p(2, "szunami", "Mii Brawler"), p(3, "pprct.", "Mii Brawler")],
      kos: [
        { at: ffaStart + 21.4, port: 3, by: 1, percent: 118 },
        { at: ffaStart + 37.9, port: 1, by: 2, percent: 143 },
      ],
    },
    play(3, {
      winner: 1,
      stocks: 1,
      stage: "Pokémon Stadium 2",
      players: [p(1, "shelly", "Roy", "red"), p(2, "szunami", "Mii Brawler", "blue"), p(3, "pprct.", "Ness", "red"), p(4, "tk", "Kirby", "blue")],
    }),
    play(4, { winner: 2, stocks: 2, stage: "Town and City", players: [p(1, "shelly", "Roy"), p(2, "pprct.", "Mii Brawler")] }),
    // The results screen of the last game was skipped; the stocks still say who won.
    {
      ...play(5, { winner: 2, stocks: 1, stage: "Hollow Bastion", players: [p(1, "shelly", "Roy"), p(2, "szunami", "Mii Brawler"), p(3, "pprct.", "Mii Brawler")] }),
      results: false,
    },
  ];
};

/** The fighter both runs read wrong on szunami's meter in the last game. Only a person can fix it: its results screen was skipped. */
export const MISREAD = { game: 5, port: 2, readAs: "Mii Gunner", really: "Mii Brawler" } as const;

const withMisread = (games: ReadonlyArray<SyntheticGame>): ReadonlyArray<SyntheticGame> =>
  games.map((game, index) =>
    index === MISREAD.game
      ? { ...game, players: game.players.map((player) => (player.port === MISREAD.port ? { ...player, character: MISREAD.readAs } : player)) }
      : game,
  );

/** What the offline run reports: every game, properly (but for the one fighter no run reads right). */
export const offlineObservations = (games: ReadonlyArray<SyntheticGame>): ReadonlyArray<Observation> =>
  withMisread(games).flatMap(gameObservations);

/** What the live run reports: the same night seen less well, plus a game that was never there. */
export const liveObservations = (games: ReadonlyArray<SyntheticGame>): ReadonlyArray<Observation> => {
  const random = seededRandom(7);
  const seen = withMisread(games).flatMap((game, index) => {
    // The second game's "GO!" is heard late, and the fifth game's results screen is not read in time.
    const observations = gameObservations(index === 4 ? { ...game, results: false } : game);
    return observations.flatMap((observation) => {
      if (index === 1 && observation.kind === "go") return [{ ...observation, at: observation.at + 1.4 }];
      // About a third of the KOs are missed as they happen.
      if (observation.kind === "ko" && random() < 0.35) return [];
      if (observation.kind === "ko-credit" && random() < 0.35) return [];
      return [observation];
    });
  });
  const ghost = games.at(-1)!.end + 34;
  return [...seen, observe("go", ghost, {}), observe("game-set", ghost + 16, {})].sort((a, b) => a.at - b.at);
};

/** The run id of the seeded offline run: one per session, the same every time. */
export const offlineRunId = (sessionId: Id): string => `offline-${derivedId(sessionId, "offline-run")}`;

const batches = <T>(items: ReadonlyArray<T>, size: number): ReadonlyArray<ReadonlyArray<T>> =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));

export type SmashNightError = SeedError | CommandError | DetectionError;

/** The shortest recording the six games fit in. */
export const SHORTEST_NIGHT_SECONDS = 540;

/** The seeded people, registered, with the nicknames that are known beforehand. Harmless to repeat. */
export const seedSmashPeople: Effect.Effect<void, CommandError, PlayerCommands> = Effect.gen(function* () {
  const players = yield* PlayerCommands;
  const system = { cause: { _tag: "System" as const } };
  for (const person of SEED_PEOPLE) {
    const playerId = seedPlayerId(person.displayName);
    yield* players
      .register(
        { playerId, displayName: person.displayName, userId: seedUserId(person.displayName) },
        { ...system, idempotencyKey: `seed-player:${playerId}` },
      )
      .pipe(Effect.catchTag("Rejected", () => Effect.void));
    if (person.linked) yield* players.linkOnlineName(playerId, { name: person.nickname, moduleId: SMASH_MODULE_ID }, system);
  }
});

/**
 * The games of the night, reported for a session that already exists and
 * whose game track is `feedId`: the live run and the fix, then the offline
 * run that replaces the live one (see the top of this file).
 */
export const seedSmashGames = (input: {
  readonly sessionId: Id;
  readonly feedId: Id;
  readonly duration: number;
  readonly stage?: SmashNightOptions["stage"];
}): Effect.Effect<void, DetectionError, Detection | ReadModels> =>
  Effect.gen(function* () {
    const detection = yield* Detection;
    const readModels = yield* ReadModels;
    const { sessionId } = input;
    const stage = input.stage ?? "all";
    // A generated night's tracks all start at the session's time zero.
    const feed = { sessionId, feedId: input.feedId, moduleId: SMASH_MODULE_ID, offsetSeconds: 0 };
    const games = smashNightGames(input.duration);
    // The detector reads known nicknames from the read side.
    yield* readModels.caughtUp;

    if (stage !== "offline") {
      // A live detector reports as it goes: a few observations at a time.
      for (const observations of batches(liveObservations(games), 25)) {
        yield* detection.observe({ ...feed, runId: "live", observations });
      }
      // "Fix this match": the last game's misread fighter. The match is found as a person would find it: by when it started.
      const matchId = yield* matchStartingAt(sessionId, games[MISREAD.game]!.start);
      if (matchId !== undefined) {
        yield* detection.correct(matchId, {
          userId: seedUserId(SEED_PEOPLE[0].displayName),
          fields: { "smash/ports": { [String(MISREAD.port)]: { character: "mii-brawler", removed: false } } },
          idempotencyKey: seedKey(sessionId, "fix-misread"),
        });
      }
    }

    if (stage !== "live") {
      const runId = offlineRunId(sessionId);
      for (const observations of batches(offlineObservations(games), 200)) {
        yield* detection.observe({ ...feed, runId, observations });
      }
      yield* detection.supersede({ sessionId, runId });
    }
    yield* readModels.caughtUp;
  });

export const seedSmashNight = (
  options: SmashNightOptions = {},
): Effect.Effect<Id, SmashNightError, SessionCommands | MediaStore | PlayerCommands | Detection | ReadModels> =>
  Effect.gen(function* () {
    const stage = options.stage ?? "all";
    const duration = Math.max(SHORTEST_NIGHT_SECONDS, options.duration ?? 600);
    const sessionId = options.sessionId ?? newId();
    if (stage !== "offline") {
      // The people first, so that the live run can put names to the meters.
      yield* seedSmashPeople;
      yield* seedSession({
        sessionId,
        title: options.title ?? "Smash night",
        duration,
        cameras: SEED_PEOPLE.map((person) => person.displayName),
        cameraOwners: SEED_PEOPLE.map((person) => seedUserId(person.displayName)),
        mics: SEED_PEOPLE.slice(0, 2).map((person) => person.displayName),
        moduleId: SMASH_MODULE_ID,
      });
    }
    yield* seedSmashGames({ sessionId, feedId: derivedId(sessionId, "game"), duration, stage });
    return sessionId;
  });

/** The id of the session's match that starts within a few seconds of `startedAt`, from the read side. */
const matchStartingAt = (sessionId: Id, startedAt: number) =>
  Effect.gen(function* () {
    const readModels = yield* ReadModels;
    yield* readModels.caughtUp;
    const session = yield* readModels.getSession(sessionId).pipe(Effect.orElseSucceed(() => undefined));
    return session?.matches.find((match) => Math.abs(match.startedAt - startedAt) < 5)?.id;
  });
