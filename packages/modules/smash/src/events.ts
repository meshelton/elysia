/**
 * The Smash module's own events, written to a match's stream next to the
 * core's `MatchStarted`, `PlayerIdentified` and `MatchEnded`.
 *
 * Every one carries the detector run it came from, so a later run can
 * replace an earlier one. Times are seconds on the session's timeline.
 * Stored events never change: a new shape is a new version with an upcaster.
 */
import { Id, RunId, Seconds, defineEvent } from "@smash-clips/core";
import * as Schema from "effect/Schema";
import { MeterColour, Port, ResultsPlayer } from "./observations.ts";

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 99 }));

/** How a name on screen was matched to a player: letter for letter, or as the closest known name. */
export const NameMatch = Schema.Literals(["exact", "fuzzy"]);
export type NameMatch = typeof NameMatch.Type;

/**
 * Something was read off one damage meter for the first time in this game:
 * that the port is there at all, its colour, name, character or stock count.
 * Only the fields that are new are present.
 */
export const PortRead = defineEvent("smash/PortRead", {
  schema: Schema.Struct({
    port: Port,
    colour: Schema.optionalKey(MeterColour),
    /** The nickname as read, tidied (see `names.ts`). */
    name: Schema.optionalKey(Text),
    /** The player the name was matched to when it was read. Absent: nobody known is called that. */
    playerId: Schema.optionalKey(Id),
    nameMatch: Schema.optionalKey(NameMatch),
    character: Schema.optionalKey(Text),
    /** The stocks the port started with (the first count read). */
    stocks: Schema.optionalKey(Count),
    runId: RunId,
  }),
});

export const StageRead = defineEvent("smash/StageRead", {
  schema: Schema.Struct({ stage: Text, runId: RunId }),
});

/** A port lost a stock. */
export const KO = defineEvent("smash/KO", {
  schema: Schema.Struct({
    at: Seconds,
    /** Who lost the stock. */
    port: Port,
    stocksLeft: Schema.optionalKey(Count),
    /** The damage they were at. */
    percent: Schema.optionalKey(Schema.Finite),
    /** True when nobody saw the KO itself: a later stock count was lower than expected. */
    inferred: Schema.optionalKey(Schema.Boolean),
    runId: RunId,
  }),
});

/**
 * A port was seen getting a KO. Which KO is not recorded: credits are paired
 * with KOs by time when the match is shown (`view.ts`), so the two can
 * arrive in either order.
 */
export const KOCredited = defineEvent("smash/KOCredited", {
  schema: Schema.Struct({
    at: Seconds,
    byPort: Port,
    victimPort: Schema.optionalKey(Port),
    runId: RunId,
  }),
});

/** The detailed results screen. Its numbers win over what was seen during the game. */
export const ResultsRead = defineEvent("smash/ResultsRead", {
  schema: Schema.Struct({
    at: Seconds,
    players: Schema.Array(
      Schema.Struct({
        ...ResultsPlayer.fields,
        /** The player the name was matched to when it was read. */
        playerId: Schema.optionalKey(Id),
        nameMatch: Schema.optionalKey(NameMatch),
      }),
    ),
    runId: RunId,
  }),
});

export const smashEvents = [PortRead, StageRead, KO, KOCredited, ResultsRead] as const;
