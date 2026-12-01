/**
 * The event store on Postgres. Tables: `migrations.ts`. Rules: the comments
 * in `services/EventStore.ts` and the tests in `testing/eventStoreContract.ts`.
 *
 * ## Ordering: why every append takes one lock
 *
 * Projections read the log as "everything after the last `global_seq` I
 * applied". That is only correct if an event can never become visible with a
 * `global_seq` lower than one a reader has already seen. An identity column
 * does not give that: transaction A takes 5, transaction B takes 6, B commits
 * first, a reader sees 6 and moves on, then A commits and 5 is skipped for
 * ever.
 *
 * So appends are serialized. Each append transaction first takes one
 * transaction-level advisory lock, then assigns `max(global_seq) + 1` itself.
 * The lock is held until the transaction ends, and Postgres makes a commit
 * visible before it releases the transaction's locks, so the next append
 * (and any reader that sees it) also sees every earlier one. Numbers are
 * given out in commit order, with no holes at all: a rolled-back append
 * consumes nothing.
 *
 * The cost is that appends to different streams queue behind each other. For
 * a friend group's game night (a few events per second at the very most) a
 * single writer at a time is far more than enough, and it keeps every reader
 * simple. Readers never take the lock.
 *
 * The advisory lock is per database, so it must be the same in every process
 * that appends: all of them go through this module.
 */
import { PgClient } from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import type { SqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import {
  EventStore,
  EventStoreError,
  VersionConflict,
  type AppendResult,
  type EventStoreShape,
} from "../services/EventStore.ts";
import { clampLimit, encodeEvents, idempotencyKeys, toStoredEvent, type EventRow } from "./rows.ts";

/** The advisory lock every append holds. An arbitrary number, fixed for ever. */
export const APPEND_LOCK_KEY = 7_203_950_114;

/** The NOTIFY channel that says "something was appended". */
export const APPENDED_CHANNEL = "eventstore_appended";

const storeError = (error: SqlError) => new EventStoreError({ message: error.message });

export const makeEventStorePostgres = Effect.gen(function* () {
  const sql = yield* PgClient;

  // The columns of every read, under names no result transformer rewrites.
  // `at` is formatted here so it does not depend on the driver's date parsing.
  const eventColumns = sql.literal(`
    global_seq::text as seq, stream_id as stream, version, type, payload, meta,
    to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
  `);

  // Sliding with room for one: a slow subscriber only needs to know that
  // something happened since it last looked, not how many times.
  const hints = yield* PubSub.sliding<void>(1);
  const hint = PubSub.publish(hints, undefined);

  // LISTEN on a connection of its own, for appends made by other processes.
  // Registered before the layer finishes building, so nothing appended after
  // that goes unsignalled.
  const drain = (notifications: Queue.Dequeue<unknown, SqlError>) =>
    Effect.forever(Queue.take(notifications).pipe(Effect.andThen(hint)));
  const firstListener = yield* sql.listen(APPENDED_CHANNEL);
  // If the listening connection drops, listen again on a new one and give one
  // hint straight away, because notifications sent in between were lost.
  // Until it is back, readers still have their own polling and the local hint
  // below.
  const listenAgain = Effect.forever(
    Effect.scoped(sql.listen(APPENDED_CHANNEL).pipe(Effect.tap(() => hint), Effect.flatMap(drain))).pipe(
      Effect.catch(() => Effect.sleep("1 second")),
    ),
  );
  yield* Effect.forkScoped(drain(firstListener).pipe(Effect.catch(() => listenAgain)));

  const append: EventStoreShape["append"] = (streamId, expectedVersion, events) => {
    const keys = JSON.stringify(idempotencyKeys(events));
    const transaction = Effect.gen(function* () {
      // Its own statement, and first. Under READ COMMITTED each statement sees
      // what was committed when it started, so the reads below see every
      // append that held the lock before this one. Folding the lock into the
      // same statement as those reads would read a view from before the wait.
      yield* sql`select pg_advisory_xact_lock(${sql.literal(String(APPEND_LOCK_KEY))})`;

      const [state] = yield* sql<{ version: number; seq: string; duplicate: boolean }>`
        select
          (select coalesce(max(version), 0) from events where stream_id = ${streamId})::int as version,
          (select coalesce(max(global_seq), 0) from events)::text as seq,
          exists (
            select 1 from event_idempotency_keys
            where stream_id = ${streamId} and key in (select jsonb_array_elements_text(${keys}::jsonb))
          ) as duplicate
      `.withoutTransform;

      // Duplicate before version: a retried command still believes the old
      // version, and must hear "already done", not "conflict".
      if (state!.duplicate) return { events: [], duplicate: true } satisfies AppendResult;
      if (state!.version !== expectedVersion) {
        // Failing here rolls the transaction back, which releases the lock.
        return yield* new VersionConflict({ streamId, expectedVersion, actualVersion: state!.version });
      }
      if (events.length === 0) return { events: [], duplicate: false } satisfies AppendResult;

      const rows = yield* sql<EventRow>`
        insert into events (global_seq, stream_id, version, type, payload, meta)
        select ${state!.seq}::bigint + n, ${streamId}, ${state!.version}::int + n, e->>'type', e->'payload', e->'meta'
        from jsonb_array_elements(${encodeEvents(events)}::jsonb) with ordinality as batch (e, n)
        order by n
        returning ${eventColumns}
      `.withoutTransform;
      yield* sql`
        insert into event_idempotency_keys (stream_id, key)
        select ${streamId}, jsonb_array_elements_text(${keys}::jsonb)
      `;
      // Inside the transaction, so it is delivered if and only if the events
      // commit, and to every listening process including this one.
      yield* sql`select pg_notify(${APPENDED_CHANNEL}, '')`;

      // RETURNING promises no order.
      const stored = rows.map(toStoredEvent).sort((a, b) => a.version - b.version);
      return { events: stored, duplicate: false } satisfies AppendResult;
    });
    return sql.withTransaction(transaction).pipe(
      // Also hint locally: it costs nothing, and covers the time the
      // listening connection may be down.
      Effect.tap((result) => (result.events.length > 0 ? hint : Effect.void)),
      Effect.catchTag("SqlError", (error) => Effect.fail(storeError(error))),
    );
  };

  return {
    append,
    readStream: (streamId, options) =>
      sql<EventRow>`
        select ${eventColumns} from events
        where stream_id = ${streamId} and version > ${options?.afterVersion ?? 0}
        order by version
      `.withoutTransform.pipe(
        Effect.map((rows) => rows.map(toStoredEvent)),
        Effect.mapError(storeError),
      ),
    head: sql<{ head: string | number }>`select coalesce(max(global_seq), 0) as head from events`.withoutTransform.pipe(
      Effect.map((rows) => Number(rows[0]?.head ?? 0)),
      Effect.mapError(storeError),
    ),
    readAll: ({ after, limit }) =>
      sql<EventRow>`
        select ${eventColumns} from events
        where global_seq > ${after}
        order by global_seq
        limit ${clampLimit(limit)}
      `.withoutTransform.pipe(
        Effect.map((rows) => rows.map(toStoredEvent)),
        Effect.mapError(storeError),
      ),
    appended: Stream.fromPubSub(hints),
  } satisfies EventStoreShape;
});

/**
 * The event store on the given Postgres client. The tables must exist: build
 * `EventStoreMigrations` (migrations.ts) first.
 *
 * Holds one pooled connection for LISTEN for as long as the layer lives.
 */
export const EventStorePostgres: Layer.Layer<EventStore, SqlError, PgClient> = Layer.effect(
  EventStore,
  makeEventStorePostgres,
);
