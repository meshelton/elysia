import { PgClient } from "@effect/sql-pg/PgClient";
import * as PgClientModule from "@effect/sql-pg/PgClient";
import { coreEvents, MarkerAdded, newId, SessionRenamed, type NewEvent } from "@smash-clips/core";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import { APPEND_LOCK_KEY, EventStorePostgres } from "../src/eventstore/EventStorePostgres.ts";
import { EventStoreMigrations, migrateEventStore, MIGRATIONS_TABLE } from "../src/eventstore/migrations.ts";
import { EventStore } from "../src/services/EventStore.ts";
import { eventStoreContract } from "../src/testing/eventStoreContract.ts";
import { freshDatabase } from "../src/testing/postgres.ts";

const cause = { _tag: "System" } as const;
const renamed = (title: string, idempotencyKey?: string): NewEvent =>
  coreEvents.make(SessionRenamed, { title }, { cause, ...(idempotencyKey ? { idempotencyKey } : {}) });
const marker = (at: number): NewEvent =>
  coreEvents.make(MarkerAdded, { markerId: newId(), at, label: "m", source: "seed" }, { cause });

/** A client with its own connection pool, as a separate process would have. */
const clientLayer = (url: string) => PgClientModule.layer({ url: Redacted.make(url) });
/** A migrated store and its client, on a pool of its own. */
const storeLayer = (url: string) =>
  EventStorePostgres.pipe(Layer.provideMerge(EventStoreMigrations), Layer.provideMerge(clientLayer(url)));

/** Stands in for a separate process: its own pool, its own listener, its own store. */
const connect = (url: string): Effect.Effect<Context.Context<EventStore | PgClient>, unknown, Scope.Scope> =>
  Layer.build(storeLayer(url));

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect));

// Each test builds the layer anew, so each gets an empty database.
eventStoreContract(
  "Postgres",
  Layer.unwrap(Effect.sync(() => storeLayer(freshDatabase().url))),
);

describe("Postgres event store", () => {
  it("rejects UPDATE, DELETE and TRUNCATE on events", () =>
    run(
      Effect.gen(function* () {
        const context = yield* connect(freshDatabase().url);
        const store = Context.get(context, EventStore);
        const sql = Context.get(context, PgClient);
        const stream = `session/${newId()}`;
        yield* store.append(stream, 0, [renamed("original")]);

        const attempts = {
          update: sql`update events set type = 'Tampered'`,
          delete: sql`delete from events`,
          truncate: sql`truncate events`,
          // The trigger is per statement, so matching no rows is no way around it.
          "update of no rows": sql`update events set type = 'Tampered' where false`,
        };
        for (const [name, attempt] of Object.entries(attempts)) {
          const error = yield* Effect.flip(attempt);
          // The driver's error names the trigger function that raised it.
          expect(JSON.stringify(error), name).toContain("events_reject_change");
        }

        const read = yield* store.readStream(stream);
        expect(read.map((e) => [e.type, e.payload])).toEqual([["SessionRenamed", { title: "original" }]]);
      }),
    ));

  it("writes nothing, not even the idempotency key, when the version is wrong", () =>
    run(
      Effect.gen(function* () {
        const store = Context.get(yield* connect(freshDatabase().url), EventStore);
        const stream = `session/${newId()}`;
        const error = yield* Effect.flip(store.append(stream, 3, [renamed("one", "key-1"), renamed("two")]));
        expect(error._tag).toBe("VersionConflict");
        // Had the key been recorded, this would come back as a duplicate.
        const result = yield* store.append(stream, 0, [renamed("one", "key-1"), renamed("two")]);
        expect(result.duplicate).toBe(false);
        expect(result.events.map((e) => [e.globalSeq, e.version])).toEqual([[1, 1], [2, 2]]);
      }),
    ));

  it("numbers the log 1, 2, 3 with no holes, even after rejected appends", () =>
    run(
      Effect.gen(function* () {
        const store = Context.get(yield* connect(freshDatabase().url), EventStore);
        const a = `session/${newId()}`;
        const b = `session/${newId()}`;
        yield* store.append(a, 0, [marker(1), marker(2)]);
        yield* Effect.flip(store.append(a, 0, [marker(99)]));
        yield* store.append(b, 0, [marker(3)]);
        const all = yield* store.readAll({ after: 0, limit: 10 });
        expect(all.map((e) => e.globalSeq)).toEqual([1, 2, 3]);
        expect(all.map((e) => e.at)).toEqual([...all.map((e) => e.at)].sort());
        expect(all[0]!.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      }),
    ));

  it("makes every append wait for the one append lock", () =>
    run(
      Effect.gen(function* () {
        const context = yield* connect(freshDatabase().url);
        const store = Context.get(context, EventStore);
        const sql = Context.get(context, PgClient);
        const held = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        // Another transaction holds the lock, as an append in progress would.
        const holder = yield* Effect.forkChild(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`select pg_advisory_xact_lock(${sql.literal(String(APPEND_LOCK_KEY))})`;
              yield* Deferred.succeed(held, undefined);
              yield* Deferred.await(release);
            }),
          ),
        );
        yield* Deferred.await(held);

        const appending = yield* Effect.forkChild(store.append(`session/${newId()}`, 0, [renamed("waits")]));
        yield* Effect.sleep("300 millis");
        expect(appending.pollUnsafe()).toBeUndefined();
        // Readers are not held up by the lock.
        expect(yield* store.readAll({ after: 0, limit: 10 })).toEqual([]);

        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);
        const result = yield* Fiber.join(appending).pipe(Effect.timeout("5 seconds"));
        expect(result.events.map((e) => e.globalSeq)).toEqual([1]);
      }),
    ));

  it("lets a reader on a third connection see every event once, in order, while two others append", () =>
    run(
      Effect.gen(function* () {
        const { url } = freshDatabase();
        const writerA = Context.get(yield* connect(url), EventStore);
        const writerB = Context.get(yield* connect(url), EventStore);
        const reader = Context.get(yield* connect(url), EventStore);

        const streamsPerWriter = 10;
        const eventsPerStream = 15;
        const total = 2 * streamsPerWriter * eventsPerStream;

        const seen: Array<{ seq: number; stream: string; version: number }> = [];
        let last = 0;
        let polls = 0;
        const readNew = Effect.gen(function* () {
          // A small page, so the reader is often in the middle of the log while writes land.
          const page = yield* reader.readAll({ after: last, limit: 7 });
          polls++;
          for (const event of page) seen.push({ seq: event.globalSeq, stream: event.streamId, version: event.version });
          last = page.at(-1)?.globalSeq ?? last;
        });

        const write = (store: typeof writerA) =>
          Effect.all(
            Array.from({ length: streamsPerWriter }, () =>
              Effect.gen(function* () {
                const stream = `session/${newId()}`;
                for (let version = 0; version < eventsPerStream; version++) {
                  yield* store.append(stream, version, [marker(version)]);
                }
              }),
            ),
            { concurrency: "unbounded" },
          );

        const polling = yield* Effect.forkChild(Effect.forever(readNew));
        yield* Effect.all([write(writerA), write(writerB)], { concurrency: "unbounded" });
        yield* Fiber.interrupt(polling);
        while (seen.length < total) {
          const before = seen.length;
          yield* readNew;
          if (seen.length === before) break;
        }

        // The reader really did read while the writers wrote.
        expect(polls).toBeGreaterThan(10);
        // Positions are dense, so a skipped event would be a missing number
        // and a repeated one a repeated number.
        expect(seen.map((e) => e.seq)).toEqual(Array.from({ length: total }, (_, i) => i + 1));
        // And each stream arrived whole and in its own order.
        const byStream = new Map<string, number[]>();
        for (const event of seen) byStream.set(event.stream, [...(byStream.get(event.stream) ?? []), event.version]);
        expect(byStream.size).toBe(2 * streamsPerWriter);
        for (const versions of byStream.values()) {
          expect(versions).toEqual(Array.from({ length: eventsPerStream }, (_, i) => i + 1));
        }
      }),
    ), 30_000);

  it("signals an append made through another client", () =>
    run(
      Effect.gen(function* () {
        const { url } = freshDatabase();
        const writer = Context.get(yield* connect(url), EventStore);
        const listener = Context.get(yield* connect(url), EventStore);

        const waiting = yield* Effect.forkChild(Stream.runHead(listener.appended));
        // Give the subscription a moment to be in place.
        yield* Effect.sleep("100 millis");
        // Nothing has been appended, so nothing has been signalled.
        expect(waiting.pollUnsafe()).toBeUndefined();

        yield* writer.append(`session/${newId()}`, 0, [renamed("from elsewhere")]);
        const signal = yield* Fiber.join(waiting).pipe(Effect.timeoutOption("5 seconds"));
        expect(signal._tag).toBe("Some");
      }),
    ));

  it("does not signal an append that failed", () =>
    run(
      Effect.gen(function* () {
        const { url } = freshDatabase();
        const writer = Context.get(yield* connect(url), EventStore);
        const listener = Context.get(yield* connect(url), EventStore);
        const waiting = yield* Effect.forkChild(Stream.runHead(listener.appended));
        yield* Effect.sleep("100 millis");
        yield* Effect.flip(writer.append(`session/${newId()}`, 5, [renamed("rejected")]));
        yield* Effect.sleep("300 millis");
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* Fiber.interrupt(waiting);
      }),
    ));

  it("applies migrations once, however often and from however many clients they run", () =>
    run(
      Effect.gen(function* () {
        const { url } = freshDatabase();
        const migrate = migrateEventStore.pipe(Effect.provide(clientLayer(url)));
        expect(yield* migrate).toEqual([[1, "create_events"]]);
        expect(yield* migrate).toEqual([]);

        // Events written between runs are still there afterwards.
        const context = yield* connect(url);
        const store = Context.get(context, EventStore);
        const stream = `session/${newId()}`;
        yield* store.append(stream, 0, [renamed("kept")]);
        // Two processes starting at the same moment.
        expect(yield* Effect.all([migrate, migrate], { concurrency: 2 })).toEqual([[], []]);
        expect(yield* store.readStream(stream)).toHaveLength(1);

        const sql = Context.get(context, PgClient);
        const applied = yield* sql<{ migration_id: number }>`select migration_id from ${sql(MIGRATIONS_TABLE)}`;
        expect(applied.map((row) => row.migration_id)).toEqual([1]);
      }),
    ));

  it("lets two clients migrate an empty database at the same moment", () =>
    run(
      Effect.gen(function* () {
        const { url } = freshDatabase();
        const migrate = migrateEventStore.pipe(Effect.provide(clientLayer(url)));
        const applied = yield* Effect.all([migrate, migrate], { concurrency: 2 });
        // One of them did the work; the other found it done.
        expect(applied.flat()).toEqual([[1, "create_events"]]);
        const store = Context.get(yield* connect(url), EventStore);
        expect(yield* store.readAll({ after: 0, limit: 1 })).toEqual([]);
      }),
    ));
});
