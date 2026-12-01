/**
 * The event log's own tables. This package owns them and migrates them with
 * its own migrations table, so its migration ids can never collide with
 * another package's (projections, BetterAuth, Effect Cluster).
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

export const MIGRATIONS_TABLE = "eventstore_migrations";

/**
 * Applied in id order, each exactly once. Never edit one that has shipped:
 * add a new one instead.
 */
const migrations: Record<string, Effect.Effect<void, SqlError, SqlClient>> = {
  "1_create_events": Effect.gen(function* () {
    const sql = yield* SqlClient;

    // `global_seq` is assigned by the store while it holds the append lock
    // (see EventStorePostgres.ts), not by an identity column: a sequence hands
    // out numbers before commit, so commit order and number order can differ.
    yield* sql`
      create table events (
        global_seq bigint primary key check (global_seq > 0),
        stream_id text not null,
        version integer not null check (version > 0),
        type text not null,
        payload jsonb not null,
        meta jsonb not null,
        -- statement_timestamp, not now(): now() is the transaction's start,
        -- which is before the wait for the append lock, so it could run
        -- backwards against global_seq.
        at timestamptz not null default statement_timestamp(),
        -- The last line of defence against two writers on one stream, and the
        -- index behind "read this stream in order".
        unique (stream_id, version)
      )
    `;

    // Keys a stream has already seen. A separate table rather than an index
    // on events.meta, so one append may carry the same key on several events.
    yield* sql`
      create table event_idempotency_keys (
        stream_id text not null,
        key text not null,
        primary key (stream_id, key)
      )
    `;

    // Append-only is enforced by the database, not only by this code, so a
    // stray script or a bug elsewhere cannot rewrite history.
    yield* sql`
      create function events_reject_change() returns trigger language plpgsql as $$
      begin
        raise exception 'the events table is append-only: % is not allowed', tg_op;
      end
      $$
    `;
    // Per statement, so even an UPDATE or DELETE that matches no rows fails.
    yield* sql`
      create trigger events_append_only
        before update or delete or truncate on events
        for each statement execute function events_reject_change()
    `;
  }),
};

const run = Migrator.make({});

/**
 * Bring the event log's tables up to date. Safe to run on every start and
 * from several processes at once: the migrator locks its table, so the others
 * wait and then find nothing left to do.
 */
export const migrateEventStore: Effect.Effect<
  ReadonlyArray<readonly [id: number, name: string]>,
  Migrator.MigrationError | SqlError,
  SqlClient
> = run({ loader: Migrator.fromRecord(migrations), table: MIGRATIONS_TABLE });

/** Runs the migrations when the layer is built. Put it under `EventStorePostgres`. */
export const EventStoreMigrations: Layer.Layer<never, Migrator.MigrationError | SqlError, SqlClient> =
  Layer.effectDiscard(migrateEventStore);
