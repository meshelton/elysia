/**
 * Matches: when each one started and ended on its session's timeline.
 *
 * A match can be found by more than one detector run, be replaced along with
 * its run, and be corrected by a person. What counts is worked out by the
 * plain fold in the core (`matchRuns.ts`): this projection keeps that fold
 * per match in `read_match_states`, and keeps `read_matches` equal to its
 * summary. A match that no run still counts for, or that a person said is
 * not a match, has no row in `read_matches`.
 *
 * A game module's own events on the same streams flow past undecoded; the
 * module's projection handles those.
 */
import {
  coreEvents,
  evolveMatchRuns,
  initialMatchRuns,
  matchSummary,
  parseStreamId,
  type Id,
  type MatchRunsState,
} from "@smash-clips/core";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { MatchRecord } from "../services/ReadModels.ts";
import { defineProjection, type Handler } from "./Projection.ts";

/** Fold one event into its match's state and bring the match's row in line with it. */
const apply: Handler<{ readonly streamId: string; readonly type: string; readonly payload: unknown; readonly globalSeq: number }> = (event) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const stream = parseStreamId(event.streamId);
    // `DetectionRunSuperseded` is also written to the session's detection stream, which is not a match.
    if (stream?.kind !== "match") return;
    const [row] = yield* sql<{ state: MatchRunsState }>`select state from read_match_states where id = ${stream.id}`;
    const state = evolveMatchRuns(row?.state ?? initialMatchRuns, event);
    yield* sql`
      insert into read_match_states (id, state) values (${stream.id}, ${JSON.stringify(state)}::jsonb)
      on conflict (id) do update set state = excluded.state`;
    const summary = matchSummary(state);
    if (summary === undefined) {
      yield* sql`delete from read_matches where id = ${stream.id}`;
      return;
    }
    yield* sql`
      insert into read_matches (id, session_id, started_at_seconds, ended_at_seconds, mode, seq)
      values (${stream.id}, ${summary.sessionId}, ${summary.startedAt}, ${summary.endedAt ?? null}, ${summary.mode ?? null}, ${event.globalSeq})
      on conflict (id) do update set
        session_id = excluded.session_id,
        started_at_seconds = excluded.started_at_seconds,
        ended_at_seconds = excluded.ended_at_seconds,
        mode = excluded.mode`;
  });

export const matchesProjection = defineProjection(coreEvents, {
  name: "matches",
  tables: ["read_matches", "read_match_states"],
  handlers: { MatchStarted: apply, MatchEnded: apply, MatchCorrected: apply, DetectionRunSuperseded: apply },
});

interface MatchRow {
  readonly id: string;
  readonly session_id: string;
  readonly started_at_seconds: number;
  readonly ended_at_seconds: number | null;
  readonly mode: string | null;
  /** From `read_match_cuts` (`matchCuts.ts`); null when the match has no cut. */
  readonly cut_file: string | null;
  readonly cut_from_seconds: number | null;
  readonly cut_to_seconds: number | null;
}

const toMatch = (row: MatchRow): MatchRecord => ({
  // Ids in these tables were checked when their events were written.
  id: row.id as Id,
  sessionId: row.session_id as Id,
  startedAt: row.started_at_seconds,
  ...(row.ended_at_seconds === null ? {} : { endedAt: row.ended_at_seconds }),
  ...(row.mode === null ? {} : { mode: row.mode }),
  ...(row.cut_file === null || row.cut_from_seconds === null || row.cut_to_seconds === null
    ? {}
    : { cut: { file: row.cut_file, from: row.cut_from_seconds, to: row.cut_to_seconds } }),
});

/**
 * A match whose session was deleted is hidden. As with clips, the check is
 * "no deleted session row" rather than a join: sessions are a different
 * projection, and a match may be applied a moment before its session.
 */
const selectMatches = (sql: SqlClient, where: { readonly sessionId: Id } | { readonly id: Id }) => sql<MatchRow>`
  select m.id, m.session_id, m.started_at_seconds, m.ended_at_seconds, m.mode,
    c.file as cut_file, c.from_seconds as cut_from_seconds, c.to_seconds as cut_to_seconds
  from read_matches m
  left join read_match_cuts c on c.match_id = m.id
  where ${"id" in where ? sql`m.id = ${where.id}` : sql`m.session_id = ${where.sessionId}`}
    and not exists (select 1 from read_sessions s where s.id = m.session_id and s.deleted)
  order by m.started_at_seconds, m.seq`;

/** A session's matches in order of start; two that start together keep log order. */
export const listMatches = (sql: SqlClient, sessionId: Id): Effect.Effect<ReadonlyArray<MatchRecord>, SqlError> =>
  selectMatches(sql, { sessionId }).pipe(Effect.map((rows) => rows.map(toMatch)));

export const getMatch = (sql: SqlClient, id: Id): Effect.Effect<MatchRecord | undefined, SqlError> =>
  selectMatches(sql, { id }).pipe(Effect.map((rows) => (rows[0] ? toMatch(rows[0]) : undefined)));
