/**
 * The Smash module's projection: one row per match stream, holding the fold
 * of everything on it, the core's events and the module's alike
 * (`packages/modules/smash/src/state.ts`).
 *
 * That fold is all there is. A match as shown, the "who is this?" queue, the
 * stats and the ratings are plain functions of these rows and of the players
 * known today, computed when they are read (`reads.ts`). So a correction, a
 * newly named nickname and a detector run replacing another need nothing
 * rebuilt: the next read is right.
 */
import { coreEventDefinitions, makeRegistry, parseStreamId } from "@smash-clips/core";
import { evolve, initialState, smashEvents, type SmashMatchState } from "@smash-clips/module-smash";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";
import { defineProjection, type Handler } from "../projections/Projection.ts";

const registry = makeRegistry([...coreEventDefinitions, ...smashEvents]);

const apply: Handler<{ readonly streamId: string; readonly type: string; readonly payload: unknown; readonly globalSeq: number }> = (event) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const stream = parseStreamId(event.streamId);
    // `DetectionRunSuperseded` is also on the session's detection stream, which is not a match.
    if (stream?.kind !== "match") return;
    const [row] = yield* sql<{ state: SmashMatchState }>`select state from read_smash_matches where id = ${stream.id}`;
    const state = evolve(row?.state ?? initialState, event);
    yield* sql`
      insert into read_smash_matches (id, session_id, state, seq)
      values (${stream.id}, ${state.sessionId ?? null}, ${JSON.stringify(state)}::jsonb, ${event.globalSeq})
      on conflict (id) do update set session_id = excluded.session_id, state = excluded.state`;
  });

export const smashProjection = defineProjection(registry, {
  name: "smash",
  tables: ["read_smash_matches"],
  handlers: {
    MatchStarted: apply,
    MatchEnded: apply,
    MatchCorrected: apply,
    DetectionRunSuperseded: apply,
    "smash/PortRead": apply,
    "smash/StageRead": apply,
    "smash/KO": apply,
    "smash/KOCredited": apply,
    "smash/ResultsRead": apply,
  },
});
