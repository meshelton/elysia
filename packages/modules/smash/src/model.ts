/** What the Smash pages are sent: a match as it is shown, the stats, and the body of a fix. */
import { Id, Seconds, Timestamp } from "@smash-clips/core";
import * as Schema from "effect/Schema";
import { MeterColour, Port } from "./observations.ts";

export const SmashMode = Schema.Literals(["1v1", "ffa", "2v2"]);
export type SmashMode = typeof SmashMode.Type;

export const MODE_NAMES: Readonly<Record<string, string>> = { "1v1": "1v1", ffa: "Free-for-all", "2v2": "2v2" };

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

export const SmashPlayer = Schema.Struct({
  port: Port,
  colour: Schema.optionalKey(MeterColour),
  /** Set in a team battle: players with the same team played together. */
  team: Schema.optionalKey(Schema.String),
  /** The nickname as it was read off the screen. */
  name: Schema.optionalKey(Schema.String),
  /** Absent for a name nobody has been matched to yet (a "who is this?"). */
  playerId: Schema.optionalKey(Id),
  displayName: Schema.optionalKey(Schema.String),
  /** True when a person said this is nobody we will ever name. Keeps the nickname out of "who is this?". */
  guest: Schema.optionalKey(Schema.Boolean),
  character: Schema.optionalKey(Schema.String),
  startingStocks: Schema.optionalKey(Schema.Int),
  stocksLeft: Schema.optionalKey(Schema.Int),
  /** 1 is the winner; team mates share a place. Absent when nobody knows how the game ended. */
  place: Schema.optionalKey(Schema.Int),
  kos: Schema.optionalKey(Schema.Int),
  falls: Schema.optionalKey(Schema.Int),
  selfDestructs: Schema.optionalKey(Schema.Int),
  damageGiven: Schema.optionalKey(Schema.Finite),
  damageTaken: Schema.optionalKey(Schema.Finite),
});
export type SmashPlayer = typeof SmashPlayer.Type;

export const SmashKo = Schema.Struct({
  /** Seconds on the session's timeline. */
  at: Seconds,
  /** Who lost the stock. */
  port: Port,
  /** Who got the KO, when known. */
  byPort: Schema.optionalKey(Port),
  /** `seen`: the detector saw who got it. `assumed`: a two-player game, so it was the other one (or a self-destruct). */
  credit: Schema.optionalKey(Schema.Literals(["seen", "assumed"])),
  stocksLeft: Schema.optionalKey(Schema.Int),
  percent: Schema.optionalKey(Schema.Finite),
  /** True when the KO itself was not seen, only the stock count afterwards. */
  inferred: Schema.optionalKey(Schema.Boolean),
});
export type SmashKo = typeof SmashKo.Type;

/** One game of Smash, as shown: the current run's reading, the results screen over it, a person's fixes over that. */
export const SmashMatch = Schema.Struct({
  id: Id,
  sessionId: Id,
  startedAt: Seconds,
  endedAt: Schema.optionalKey(Seconds),
  mode: Schema.optionalKey(Schema.String),
  stage: Schema.optionalKey(Schema.String),
  /** The detector run this reading is from. Absent for a match started by hand. */
  runId: Schema.optionalKey(Schema.String),
  /** In port order. */
  players: Schema.Array(SmashPlayer),
  /** In time order. */
  kos: Schema.Array(SmashKo),
  /** True when the results screen was read: placements and totals are its numbers. */
  resultsRead: Schema.Boolean,
  /** True when a person has fixed something. */
  corrected: Schema.Boolean,
  /** True when a person said this is not a match. It is kept, so that it can be put back, and counts for nothing. */
  deleted: Schema.Boolean,
  /** Where the results screen said something else than was seen during the game, in words. */
  notes: Schema.Array(Schema.String),
});
export type SmashMatch = typeof SmashMatch.Type;

/**
 * "Fix this match". Only what is sent changes; everything else stays as
 * read, and a later fix of the same thing wins.
 *
 * - `deleted` takes a false detection out of the lists and the stats;
 *   `deleted: false` puts it back.
 * - `players` changes who was on a port (`playerId: null` for a guest
 *   nobody will ever name), their character or team, adds a port the
 *   detector never read, or removes one it read by mistake.
 * - `places` is the result: a place for every player (1 is the winner, team
 *   mates share a place), or `null` for "nobody knows who won".
 */
export const SmashCorrection = Schema.Struct({
  deleted: Schema.optionalKey(Schema.Boolean),
  mode: Schema.optionalKey(SmashMode),
  stage: Schema.optionalKey(Text),
  startedAt: Schema.optionalKey(Seconds),
  endedAt: Schema.optionalKey(Seconds),
  players: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        port: Port,
        playerId: Schema.optionalKey(Schema.NullOr(Id)),
        character: Schema.optionalKey(Text),
        team: Schema.optionalKey(Text),
        removed: Schema.optionalKey(Schema.Boolean),
      }),
    ).check(Schema.isMaxLength(8)),
  ),
  places: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({ port: Port, place: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })) }),
      ).check(Schema.isMaxLength(8)),
    ),
  ),
});
export type SmashCorrection = typeof SmashCorrection.Type;

/** A player as the Smash pages list them: who they are and the Switch nicknames they are known by. */
export const SmashPerson = Schema.Struct({
  id: Id,
  displayName: Schema.String,
  /** False for a guest: a player with no login. */
  hasAccount: Schema.Boolean,
  nicknames: Schema.Array(Schema.String),
});
export type SmashPerson = typeof SmashPerson.Type;

/** A nickname seen in games that belongs to nobody yet. */
export const UnknownName = Schema.Struct({
  name: Schema.String,
  /** How many games it appears in. */
  games: Schema.Int,
  /** A session it was seen in (the newest), to go and look. */
  lastSessionId: Id,
});
export type UnknownName = typeof UnknownName.Type;

const WinLoss = Schema.Struct({ wins: Schema.Int, losses: Schema.Int });

export const PlayerStats = Schema.Struct({
  playerId: Id,
  displayName: Schema.String,
  /** Finished games this player was in. */
  games: Schema.Int,
  oneVsOne: WinLoss,
  twoVsTwo: WinLoss,
  freeForAll: Schema.Struct({
    games: Schema.Int,
    /** How often they came 1st, 2nd, 3rd, 4th (and so on). */
    placements: Schema.Array(Schema.Int),
  }),
  kos: Schema.Int,
  falls: Schema.Int,
  selfDestructs: Schema.Int,
  /** Present once the player has a rated game. */
  rating: Schema.optionalKey(
    Schema.Struct({
      mu: Schema.Finite,
      sigma: Schema.Finite,
      /** `mu - 3 sigma`: the number the table is ordered by. */
      ordinal: Schema.Finite,
      games: Schema.Int,
      /** The ordinal after each rated game, oldest first. */
      history: Schema.Array(Schema.Struct({ matchId: Id, at: Timestamp, ordinal: Schema.Finite })),
    }),
  ),
});
export type PlayerStats = typeof PlayerStats.Type;

export const SmashStats = Schema.Struct({
  /** Finished games with at least two players. */
  games: Schema.Int,
  /** Mean length of those games in seconds, overall and by mode. Absent with no games. */
  averageGameSeconds: Schema.optionalKey(Schema.Finite),
  byMode: Schema.Array(Schema.Struct({ mode: Schema.String, games: Schema.Int, averageGameSeconds: Schema.Finite })),
  /** Best rating first; players without a rating after, by name. */
  players: Schema.Array(PlayerStats),
  /** 1v1 records between two players, most played first. `a` is the one with more wins. */
  headToHead: Schema.Array(Schema.Struct({ a: Id, b: Id, aWins: Schema.Int, bWins: Schema.Int })),
  characters: Schema.Array(
    Schema.Struct({
      character: Schema.String,
      games: Schema.Int,
      wins: Schema.Int,
      players: Schema.Array(Schema.Struct({ playerId: Id, games: Schema.Int, wins: Schema.Int })),
    }),
  ),
  stages: Schema.Array(
    Schema.Struct({
      stage: Schema.String,
      games: Schema.Int,
      /** Who wins there most: wins per player, most first. */
      winners: Schema.Array(Schema.Struct({ playerId: Id, wins: Schema.Int })),
    }),
  ),
  /** 2v2 teams of two, by wins. */
  duos: Schema.Array(Schema.Struct({ players: Schema.Array(Id), games: Schema.Int, wins: Schema.Int })),
});
export type SmashStats = typeof SmashStats.Type;
