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
import { Seconds } from "./common.ts";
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

/** A person fixed the match. Corrections survive projection replays and detector re-runs. */
export const MatchCorrected = defineEvent("MatchCorrected", {
  schema: Schema.Struct({
    correctedByUserId: Schema.String,
    /** The corrected fields, by name. Module fields are namespaced, e.g. `smash/stage`. */
    fields: Schema.Record(Schema.String, Schema.Json),
  }),
});

/** A new offline run replaced an earlier one; projections drop the old run's events. */
export const DetectionRunSuperseded = defineEvent("DetectionRunSuperseded", {
  schema: Schema.Struct({ runId: RunId, supersededByRunId: RunId }),
});

export const matchEvents = [
  MatchStarted,
  PlayerIdentified,
  MatchEnded,
  MatchCorrected,
  DetectionRunSuperseded,
] as const;
