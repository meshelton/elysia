/**
 * The core match vocabulary, deliberately tiny. Everything game-specific
 * (`smash/KO`, `factorio/RocketLaunched`) is defined by its module under its
 * own namespace.
 *
 * Phase 2 defines these so the log's shape is settled; the Match entity
 * arrives with the manual "new match" button in phase 3.
 */
import * as Schema from "effect/Schema";
import { Id } from "../ids.ts";
import { MediaKey, Seconds, Timestamp } from "./common.ts";
import { defineEvent } from "./define.ts";

/** Which detector pass an observation came from: `live`, then one id per offline run. */
export const RunId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

export const MatchStarted = defineEvent("MatchStarted", {
  schema: Schema.Struct({
    matchId: Id,
    sessionId: Id,
    startedAt: Seconds,
    mode: Schema.optionalKey(Schema.String),
    runId: Schema.optionalKey(RunId),
  }),
});

export const PlayerIdentified = defineEvent("PlayerIdentified", {
  schema: Schema.Struct({
    playerId: Id,
    feedId: Schema.optionalKey(Id),
    team: Schema.optionalKey(Schema.String),
    runId: Schema.optionalKey(RunId),
  }),
});

export const MatchEnded = defineEvent("MatchEnded", {
  schema: Schema.Struct({
    endedAt: Seconds,
    /** Placements, best first; each place is one or more players (a team). Absent when there is no winner. */
    outcome: Schema.optionalKey(Schema.Array(Schema.Array(Id))),
    runId: Schema.optionalKey(RunId),
  }),
});

/**
 * A person fixed the match. Corrections survive projection replays and
 * detector re-runs: they are applied on top of whichever run is current.
 *
 * The core knows four fields (`matchRuns.ts`):
 *
 * - `deleted` (boolean): this is not a match (a false detection). `false` brings it back.
 * - `mode` (string): the mode it was really played in.
 * - `startedAt`, `endedAt` (seconds on the session's timeline): when it really started and ended.
 *
 * Everything else belongs to the game module and is namespaced, e.g.
 * `smash/stage`. A later correction of the same field wins.
 */
export const MatchCorrected = defineEvent("MatchCorrected", {
  schema: Schema.Struct({
    correctedByUserId: Schema.String,
    /** The corrected fields, by name. Module fields are namespaced, e.g. `smash/stage`. */
    fields: Schema.Record(Schema.String, Schema.Json),
  }),
});

/**
 * A new detector run replaced an earlier one; projections drop the old run's
 * events and keep the new run's.
 *
 * Written to the session's `detection` stream, and to the stream of every
 * match the old run found. A match the new run also finds keeps its id (and
 * so its corrections); one it does not find is no longer a match.
 */
export const DetectionRunSuperseded = defineEvent("DetectionRunSuperseded", {
  schema: Schema.Struct({ runId: RunId, supersededByRunId: RunId }),
});

/**
 * A detector run found the start of a match. Written to the session's
 * `detection` stream before anything is written to the match's own stream,
 * so the list of "which run found which match, starting when" has one writer
 * per session. A later run that finds a start close to this one reuses
 * `matchId`.
 */
export const MatchDetected = defineEvent("MatchDetected", {
  schema: Schema.Struct({
    matchId: Id,
    runId: RunId,
    /** The game feed the run was watching. */
    feedId: Id,
    /** Seconds on the session's timeline. */
    startedAt: Seconds,
  }),
});

/**
 * The match was cut into a file of its own while its night was still going
 * (with the relay, from its live pieces), so it can be watched before the
 * night is assembled. A later cut of the same match replaces an earlier one.
 * Written by the match's workflow (`MatchWatchable`), once per cut.
 */
export const MatchCutMade = defineEvent("MatchCutMade", {
  schema: Schema.Struct({
    matchId: Id,
    sessionId: Id,
    /** The cut's key in the media bucket. Never a link. */
    file: MediaKey,
    /** The stretch of the session's timeline the file holds, in seconds. */
    from: Seconds,
    to: Seconds,
    madeAt: Timestamp,
  }),
});

export const matchEvents = [
  MatchStarted,
  PlayerIdentified,
  MatchEnded,
  MatchCorrected,
  DetectionRunSuperseded,
  MatchDetected,
  MatchCutMade,
] as const;
