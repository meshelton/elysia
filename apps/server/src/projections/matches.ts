/**
 * Matches: when each one started and ended on its session's timeline.
 *
 * Only `MatchStarted` and `MatchEnded` are handled so far. Players, manual
 * corrections and detector runs replacing one another arrive with the
 * detectors; until then their events flow past undecoded.
 */
import { coreEvents, type Id } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { MatchRecord } from "../services/ReadModels.ts";
import { entityId } from "./entityId.ts";
import { defineProjection } from "./Projection.ts";

export const matchesProjection = defineProjection(coreEvents, {
  name: "matches",
  tables: ["read_matches"],
  handlers: {
    MatchStarted: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const { matchId, sessionId, startedAt, mode } = event.payload;
        yield* sql`
          insert into read_matches (id, session_id, started_at_seconds, mode, seq)
          values (${matchId}, ${sessionId}, ${startedAt}, ${mode ?? null}, ${event.globalSeq})
          on conflict (id) do nothing`;
      }),

    MatchEnded: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const matchId = yield* entityId(event, "match");
        yield* sql`update read_matches set ended_at_seconds = ${event.payload.endedAt} where id = ${matchId}`;
      }),
  },
});

interface MatchRow {
  readonly id: string;
  readonly session_id: string;
  readonly started_at_seconds: number;
  readonly ended_at_seconds: number | null;
  readonly mode: string | null;
}

const toMatch = (row: MatchRow): MatchRecord => ({
  // Ids in these tables were checked when their events were written.
  id: row.id as Id,
  sessionId: row.session_id as Id,
  startedAt: row.started_at_seconds,
  ...(row.ended_at_seconds === null ? {} : { endedAt: row.ended_at_seconds }),
  ...(row.mode === null ? {} : { mode: row.mode }),
});

/**
 * A match whose session was deleted is hidden. As with clips, the check is
 * "no deleted session row" rather than a join: sessions are a different
 * projection, and a match may be applied a moment before its session.
 */
const selectMatches = (sql: SqlClient, where: { readonly sessionId: Id } | { readonly id: Id }) => sql<MatchRow>`
  select m.id, m.session_id, m.started_at_seconds, m.ended_at_seconds, m.mode
  from read_matches m
  where ${"id" in where ? sql`m.id = ${where.id}` : sql`m.session_id = ${where.sessionId}`}
    and not exists (select 1 from read_sessions s where s.id = m.session_id and s.deleted)
  order by m.started_at_seconds, m.seq`;

/** A session's matches in order of start; two that start together keep log order. */
export const listMatches = (sql: SqlClient, sessionId: Id): Effect.Effect<ReadonlyArray<MatchRecord>, SqlError> =>
  selectMatches(sql, { sessionId }).pipe(Effect.map((rows) => rows.map(toMatch)));

export const getMatch = (sql: SqlClient, id: Id): Effect.Effect<MatchRecord | undefined, SqlError> =>
  selectMatches(sql, { id }).pipe(Effect.map((rows) => (rows[0] ? toMatch(rows[0]) : undefined)));
