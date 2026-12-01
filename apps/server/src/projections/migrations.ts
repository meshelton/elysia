/**
 * The read side's tables. Everything here except `projection_checkpoints` can
 * be emptied and refilled from the event log, so a change of shape may also
 * be made by adding a migration that alters the tables and then rebuilding.
 *
 * These migrations keep their own bookkeeping table, `projection_migrations`,
 * apart from the event store's and the sign-in tables'.
 *
 * Conventions:
 * - Tables are named `read_*`, so nobody mistakes them for a source of truth
 *   (or for BetterAuth's own `session` table).
 * - Ids and timestamps are `text`, stored exactly as the events carry them,
 *   so a read returns what was written. Ordering by time casts to
 *   `timestamptz`.
 * - `seq` is the `globalSeq` of the event that created the row. It breaks
 *   ties when two rows carry the same time.
 */
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import { SqlClient } from "effect/sql/SqlClient";

const initial = Effect.gen(function* () {
  const sql = yield* SqlClient;

  // One row per projection: the last event it has applied.
  yield* sql`
    create table projection_checkpoints (
      name text primary key,
      last_seq bigint not null,
      updated_at timestamptz not null default now()
    )`;

  yield* sql`
    create table read_sessions (
      id text primary key,
      title text not null,
      started_at text not null,
      status text not null,
      duration double precision,
      module_id text,
      -- A deleted session keeps its row, so that clips (a different
      -- projection) can tell their session is gone.
      deleted boolean not null default false,
      seq bigint not null
    )`;
  yield* sql`
    create table read_session_tracks (
      session_id text not null,
      -- Order within SessionAssembled.
      position integer not null,
      track_id text not null,
      kind text not null,
      label text not null,
      owner_user_id text,
      offset_seconds double precision not null,
      original text not null,
      preview text,
      width integer,
      height integer,
      fps double precision,
      has_audio boolean not null,
      primary key (session_id, position)
    )`;
  yield* sql`
    create table read_session_markers (
      marker_id text primary key,
      session_id text not null,
      at_seconds double precision not null,
      label text not null,
      source text not null,
      seq bigint not null
    )`;
  yield* sql`create index read_session_markers_session on read_session_markers (session_id)`;

  yield* sql`
    create table read_clips (
      id text primary key,
      session_id text not null,
      title text not null,
      status text not null,
      start_seconds double precision not null,
      end_seconds double precision not null,
      layout jsonb not null,
      public boolean not null default false,
      created_at text not null,
      created_by_user_id text not null,
      file text,
      size_bytes bigint,
      failure text,
      seq bigint not null
    )`;
  yield* sql`create index read_clips_session on read_clips (session_id)`;

  yield* sql`
    create table read_players (
      id text primary key,
      display_name text not null,
      user_id text,
      -- Set by PlayerMerged: the player that now stands for this one.
      merged_into text,
      seq bigint not null
    )`;
  yield* sql`create index read_players_user on read_players (user_id)`;
  yield* sql`
    create table read_player_online_names (
      -- Within one game an in-game name belongs to one player.
      module_id text not null,
      name text not null,
      player_id text not null,
      seq bigint not null,
      primary key (module_id, name)
    )`;
  yield* sql`create index read_player_online_names_player on read_player_online_names (player_id)`;
});

/** Bring the read side's tables up to date. Safe to run on every start. */
export const migrateReadModels = Migrator.make({})({
  loader: Migrator.fromRecord({ "0001_read_models": initial }),
  table: "projection_migrations",
});
