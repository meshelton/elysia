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

const recordingsAndMatches = Effect.gen(function* () {
  const sql = yield* SqlClient;

  // One row per TrackRecorded: the raw files assembly works from.
  yield* sql`
    create table read_session_recordings (
      session_id text not null,
      track_id text not null,
      kind text not null,
      label text not null,
      owner_user_id text,
      started_at text not null,
      ended_at text not null,
      file text not null,
      mime_type text not null,
      seq bigint not null,
      primary key (session_id, track_id)
    )`;

  yield* sql`
    create table read_matches (
      id text primary key,
      session_id text not null,
      -- Seconds on the session's timeline, not clock times.
      started_at_seconds double precision not null,
      ended_at_seconds double precision,
      mode text,
      seq bigint not null
    )`;
  yield* sql`create index read_matches_session on read_matches (session_id)`;

  // The sessions projection has already walked past every TrackRecorded in
  // the log without keeping it. Send it back to the start, so the runner
  // refills its tables, recordings included, when it comes up after this
  // migration. The checkpoint is taken first and the tables second, the same
  // order as a runner's own transaction, so a runner still going in another
  // process cannot deadlock with this; it finds its checkpoint moved, drops
  // its batch and starts over too. (The new `matches` projection has no
  // checkpoint yet and so starts from the beginning by itself.)
  yield* sql`update projection_checkpoints set last_seq = 0, updated_at = now() where name = 'sessions'`;
  yield* sql`truncate table read_sessions, read_session_tracks, read_session_markers`;
});

const detectorRuns = Effect.gen(function* () {
  const sql = yield* SqlClient;

  // One row per match stream: the fold of its core events (`matchRuns.ts` in
  // the core). `read_matches` is that fold's summary, and has no row for a
  // match no detector run still counts for or that a person deleted.
  yield* sql`create table read_match_states (id text primary key, state jsonb not null)`;

  // The Smash module's own table: one row per match stream, holding the fold
  // of everything on it (`packages/modules/smash/src/state.ts`). The match
  // lists and the stats are computed from these rows when they are read.
  yield* sql`
    create table read_smash_matches (
      id text primary key,
      -- Null until the stream's MatchStarted has been seen.
      session_id text,
      state jsonb not null,
      seq bigint not null
    )`;
  yield* sql`create index read_smash_matches_session on read_smash_matches (session_id)`;

  // The matches projection now keeps a state per match. Send it back to the
  // start so it refills both tables (same order as in 0002: the checkpoint
  // first, the tables second).
  yield* sql`update projection_checkpoints set last_seq = 0, updated_at = now() where name = 'matches'`;
  yield* sql`truncate table read_matches`;
  // SessionModuleSet is new; a log written before this code has none, so the sessions need no replay.
});

const matchCuts = Effect.gen(function* () {
  const sql = yield* SqlClient;
  // A match cut into a file of its own during its night (`matchCuts.ts`). Its
  // projection is new, so it starts from the beginning of the log by itself.
  yield* sql`
    create table read_match_cuts (
      match_id text primary key,
      session_id text not null,
      file text not null,
      from_seconds double precision not null,
      to_seconds double precision not null,
      made_at text not null
    )`;
});

/** Bring the read side's tables up to date. Safe to run on every start. */
export const migrateReadModels = Migrator.make({})({
  loader: Migrator.fromRecord({
    "0001_read_models": initial,
    "0002_recordings_and_matches": recordingsAndMatches,
    "0003_detector_runs": detectorRuns,
    "0004_match_cuts": matchCuts,
  }),
  table: "projection_migrations",
});
