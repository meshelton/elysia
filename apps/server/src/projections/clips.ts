/** Clips: requested, rendered or failed, renamed, shared, deleted. */
import { coreEvents, type ClipLayout, type Id } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { ClipRecord } from "../services/ReadModels.ts";
import { entityId } from "./entityId.ts";
import { defineProjection } from "./Projection.ts";

export const clipsProjection = defineProjection(coreEvents, {
  name: "clips",
  tables: ["read_clips"],
  handlers: {
    ClipRequested: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const clip = event.payload;
        yield* sql`
          insert into read_clips
            (id, session_id, title, status, start_seconds, end_seconds, layout, created_at, created_by_user_id, seq)
          values
            (${clip.clipId}, ${clip.sessionId}, ${clip.title}, 'rendering', ${clip.start}, ${clip.end},
             ${JSON.stringify(clip.layout)}::jsonb, ${clip.requestedAt}, ${clip.requestedByUserId}, ${event.globalSeq})
          on conflict (id) do nothing`;
      }),

    ClipRendered: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const clipId = yield* entityId(event, "clip");
        // A render that succeeds after an earlier failure clears the failure.
        yield* sql`
          update read_clips
          set status = 'ready', file = ${event.payload.file}, size_bytes = ${event.payload.sizeBytes}, failure = null
          where id = ${clipId}`;
      }),

    ClipFailed: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const clipId = yield* entityId(event, "clip");
        yield* sql`update read_clips set status = 'failed', failure = ${event.payload.reason} where id = ${clipId}`;
      }),

    ClipRenamed: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const clipId = yield* entityId(event, "clip");
        yield* sql`update read_clips set title = ${event.payload.title} where id = ${clipId}`;
      }),

    ClipVisibilityChanged: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const clipId = yield* entityId(event, "clip");
        yield* sql`update read_clips set public = ${event.payload.public} where id = ${clipId}`;
      }),

    ClipDeleted: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const clipId = yield* entityId(event, "clip");
        yield* sql`delete from read_clips where id = ${clipId}`;
      }),
  },
});

interface ClipRow {
  readonly id: string;
  readonly session_id: string;
  readonly title: string;
  readonly status: ClipRecord["status"];
  readonly start_seconds: number;
  readonly end_seconds: number;
  readonly layout: ClipLayout;
  readonly public: boolean;
  readonly created_at: string;
  readonly created_by_user_id: string;
  readonly file: string | null;
  readonly size_bytes: number | null;
  readonly failure: string | null;
}

const toClip = (row: ClipRow): ClipRecord => ({
  id: row.id as Id,
  sessionId: row.session_id as Id,
  title: row.title,
  status: row.status,
  start: row.start_seconds,
  end: row.end_seconds,
  layout: row.layout,
  public: row.public,
  createdAt: row.created_at,
  createdByUserId: row.created_by_user_id,
  ...(row.file === null ? {} : { file: row.file }),
  ...(row.size_bytes === null ? {} : { sizeBytes: row.size_bytes }),
  ...(row.failure === null ? {} : { failure: row.failure }),
});

/**
 * A clip whose session was deleted is hidden too: its media went with the
 * session. The check is written as "no deleted session row" rather than a
 * join, because the two tables belong to different projections and the clip
 * may be applied a moment before its session.
 */
const selectClips = (
  sql: SqlClient,
  where: { readonly sessionId: Id } | { readonly id: Id } | { readonly status: ClipRecord["status"] },
) => sql<ClipRow>`
  select c.id, c.session_id, c.title, c.status, c.start_seconds, c.end_seconds, c.layout, c.public,
         c.created_at, c.created_by_user_id, c.file, c.size_bytes::float8 as size_bytes, c.failure
  from read_clips c
  where ${
    "id" in where
      ? sql`c.id = ${where.id}`
      : "status" in where
        ? sql`c.status = ${where.status}`
        : sql`c.session_id = ${where.sessionId}`
  }
    and not exists (select 1 from read_sessions s where s.id = c.session_id and s.deleted)
  order by c.created_at::timestamptz desc, c.seq desc`;

export const listClips = (sql: SqlClient, sessionId: Id): Effect.Effect<ReadonlyArray<ClipRecord>, SqlError> =>
  selectClips(sql, { sessionId }).pipe(Effect.map((rows) => rows.map(toClip)));

/** Oldest first: the order they were asked for. */
export const listClipsWithStatus = (
  sql: SqlClient,
  status: ClipRecord["status"],
): Effect.Effect<ReadonlyArray<ClipRecord>, SqlError> =>
  selectClips(sql, { status }).pipe(Effect.map((rows) => rows.map(toClip).reverse()));

export const getClip = (sql: SqlClient, id: Id): Effect.Effect<ClipRecord | undefined, SqlError> =>
  selectClips(sql, { id }).pipe(Effect.map((rows) => (rows[0] ? toClip(rows[0]) : undefined)));
