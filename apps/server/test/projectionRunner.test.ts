/**
 * The runner's own rules, tested with a toy projection whose tables would
 * show any event applied twice (a counter) or out of order (a list of seqs).
 */
import { coreEvents, MarkerAdded, newId, SessionRenamed, type NewEvent } from "@smash-clips/core";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { SqlClient } from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import { migrateReadModels } from "../src/projections/migrations.ts";
import { defineProjection, ProjectionHandlerError, type Projection } from "../src/projections/Projection.ts";
import { makeProjectionRunner, ProjectionRunner } from "../src/projections/runner.ts";
import { appendTo, runWithLogAndDatabase } from "../src/projections/testSupport.ts";
import { EventStore } from "../src/services/EventStore.ts";

const cause = { _tag: "System" } as const;
const renamed = (title: string): NewEvent => coreEvents.make(SessionRenamed, { title }, { cause });
const marker = (): NewEvent =>
  coreEvents.make(MarkerAdded, { markerId: newId(), at: 1, label: "m", source: "seed" }, { cause });
/** Stored as a rename, but its payload does not fit the schema. */
const brokenRename: NewEvent = { type: "SessionRenamed", payload: { title: 42 }, meta: { schemaVersion: 1, cause } };
/** A type no registry here knows, as a game module's event would be. */
const moduleEvent: NewEvent = { type: "smash/KO", payload: { anything: true }, meta: { schemaVersion: 1, cause } };

/** Counts renames per title and lists the seqs it saw. A title of "refuse" is refused by the handler. */
const titles = defineProjection(coreEvents, {
  name: "titles",
  tables: ["toy_titles", "toy_seen"],
  handlers: {
    SessionRenamed: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        if (event.payload.title === "refuse") return yield* new ProjectionHandlerError({ message: "refused" });
        yield* sql`insert into toy_seen (seq) values (${event.globalSeq})`;
        yield* sql`
          insert into toy_titles (title, n) values (${event.payload.title}, 1)
          on conflict (title) do update set n = toy_titles.n + 1`;
      }),
  },
});

/** A second projection in the same runner, to show one stopping leaves the other alone. */
const markers = defineProjection(coreEvents, {
  name: "markers",
  tables: ["toy_markers"],
  handlers: {
    MarkerAdded: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        yield* sql`insert into toy_markers (seq) values (${event.globalSeq})`;
      }),
  },
});

const setUp = Effect.gen(function* () {
  const sql = yield* SqlClient;
  yield* migrateReadModels;
  yield* sql`create table toy_titles (title text primary key, n integer not null)`;
  yield* sql`create table toy_seen (id serial primary key, seq bigint not null)`;
  yield* sql`create table toy_markers (seq bigint not null)`;
});

const counts = Effect.gen(function* () {
  const sql = yield* SqlClient;
  const rows = yield* sql<{ title: string; n: number }>`select title, n from toy_titles order by title`;
  return Object.fromEntries(rows.map((row) => [row.title, row.n]));
});
/** The seqs applied, in the order they were applied. */
const seen = Effect.gen(function* () {
  const sql = yield* SqlClient;
  return (yield* sql<{ seq: number }>`select seq::int as seq from toy_seen order by id`).map((row) => row.seq);
});
const markerSeqs = Effect.gen(function* () {
  const sql = yield* SqlClient;
  return (yield* sql<{ seq: number }>`select seq::int as seq from toy_markers order by seq`).map((row) => row.seq);
});
const checkpoint = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const rows = yield* sql<{ n: number }>`select last_seq::int as n from projection_checkpoints where name = ${name}`;
    // No row yet means nothing was ever committed for the projection.
    return rows[0]?.n ?? 0;
  });

const position = (runner: { readonly status: ProjectionRunner["Service"]["status"] }, name: string) =>
  runner.status.pipe(Effect.map((all) => all.find((status) => status.name === name)!));

const stream = () => `session/${newId()}`;

describe("projection runner", () => {
  it("applies events in log order across batches and records the checkpoint", () =>
    runWithLogAndDatabase(
      Effect.gen(function* () {
        yield* setUp;
        const a = stream();
        const b = stream();
        yield* appendTo(a, renamed("x"), renamed("y"));
        yield* appendTo(b, renamed("x"));
        yield* appendTo(a, renamed("x"), renamed("z"));
        // A batch size that does not divide the log.
        const runner = yield* makeProjectionRunner({ projections: [titles], batchSize: 2 });
        yield* runner.catchUp;
        expect(yield* seen).toEqual([1, 2, 3, 4, 5]);
        expect(yield* counts).toEqual({ x: 3, y: 1, z: 1 });
        expect(yield* checkpoint("titles")).toBe(5);
        expect((yield* position(runner, "titles")).position).toBe(5);
      }),
    ));

  it("skips event types no handler wants, even ones it cannot decode, and still moves the checkpoint", () =>
    runWithLogAndDatabase(
      Effect.gen(function* () {
        yield* setUp;
        const a = stream();
        yield* appendTo(a, renamed("x"), marker(), moduleEvent, renamed("x"), marker(), moduleEvent);
        const runner = yield* makeProjectionRunner({ projections: [titles] });
        yield* runner.catchUp;
        expect(yield* seen).toEqual([1, 4]);
        // Past the trailing unwanted events too, so they are not read again.
        expect(yield* checkpoint("titles")).toBe(6);
        expect((yield* position(runner, "titles")).failure).toBeUndefined();
      }),
    ));

  it("a new runner continues from the checkpoint without re-applying or skipping", () =>
    runWithLogAndDatabase(
      Effect.gen(function* () {
        yield* setUp;
        const a = stream();
        yield* appendTo(a, renamed("x"), renamed("x"), renamed("x"));
        const first = yield* makeProjectionRunner({ projections: [titles], batchSize: 2 });
        yield* first.catchUp;
        expect(yield* counts).toEqual({ x: 3 });

        // `first` is gone; the log grows while nothing is running.
        yield* appendTo(a, renamed("x"), renamed("y"));
        const second = yield* makeProjectionRunner({ projections: [titles], batchSize: 2 });
        expect((yield* position(second, "titles")).position).toBe(3);
        yield* second.catchUp;
        // Re-applying would give x: 7; skipping would lose 4 or 5.
        expect(yield* counts).toEqual({ x: 4, y: 1 });
        expect(yield* seen).toEqual([1, 2, 3, 4, 5]);
      }),
    ));

  it("rolls back a batch whose transaction fails, so a retry applies each event once", () =>
    runWithLogAndDatabase(
      Effect.gen(function* () {
        yield* setUp;
        const sql = yield* SqlClient;
        yield* appendTo(stream(), renamed("x"), renamed("y"), renamed("x"));
        // The second event's write will fail: "y" may not be counted.
        yield* sql`alter table toy_titles add constraint no_y check (title <> 'y')`;
        const runner = yield* makeProjectionRunner({ projections: [titles] });
        const failed = yield* Effect.exit(runner.catchUp);
        expect(Exit.isFailure(failed)).toBe(true);
        // The first event's writes went with the rest of the batch.
        expect(yield* seen).toEqual([]);
        expect(yield* checkpoint("titles")).toBe(0);

        yield* sql`alter table toy_titles drop constraint no_y`;
        yield* runner.catchUp;
        expect(yield* counts).toEqual({ x: 2, y: 1 });
        expect(yield* seen).toEqual([1, 2, 3]);
      }),
    ));

  it("two runners on one database never apply an event twice", () =>
    runWithLogAndDatabase(
      Effect.gen(function* () {
        yield* setUp;
        const a = stream();
        const one = yield* makeProjectionRunner({ projections: [titles], batchSize: 3 });
        const two = yield* makeProjectionRunner({ projections: [titles], batchSize: 3 });
        for (let round = 0; round < 5; round++) {
          yield* appendTo(a, ...Array.from({ length: 7 }, () => renamed("x")));
          yield* Effect.all([one.catchUp, two.catchUp], { concurrency: "unbounded" });
        }
        expect(yield* counts).toEqual({ x: 35 });
        expect(yield* seen).toEqual(Array.from({ length: 35 }, (_, i) => i + 1));
      }),
    ));

  it("a runner that fell behind another picks up from the stored checkpoint", () =>
    runWithLogAndDatabase(
      Effect.gen(function* () {
        yield* setUp;
        const a = stream();
        const one = yield* makeProjectionRunner({ projections: [titles] });
        const two = yield* makeProjectionRunner({ projections: [titles] });
        yield* appendTo(a, renamed("x"), renamed("x"));
        yield* one.catchUp;
        yield* appendTo(a, renamed("x"));
        // `two` still believes the projection is at 0.
        yield* two.catchUp;
        expect(yield* counts).toEqual({ x: 3 });
        expect((yield* position(two, "titles")).position).toBe(3);
      }),
    ));

  it("rebuild empties the tables and replays from the start", () =>
    runWithLogAndDatabase(
      Effect.gen(function* () {
        yield* setUp;
        const sql = yield* SqlClient;
        yield* appendTo(stream(), renamed("x"), renamed("y"), renamed("x"));
        const runner = yield* makeProjectionRunner({ projections: [titles, markers], batchSize: 2 });
        yield* runner.catchUp;
        // Damage a real replay would repair.
        yield* sql`update toy_titles set n = 99`;
        yield* sql`insert into toy_titles (title, n) values ('ghost', 1)`;
        yield* sql`insert into toy_markers (seq) values (1234)`;

        yield* runner.rebuild("titles");
        expect(yield* counts).toEqual({ x: 2, y: 1 });
        expect(yield* seen).toEqual([1, 2, 3]);
        expect(yield* checkpoint("titles")).toBe(3);
        // Only the named projection's tables were touched.
        expect(yield* markerSeqs).toEqual([1234]);

        const unknown = yield* Effect.flip(runner.rebuild("nope"));
        expect(unknown._tag).toBe("UnknownProjection");
      }),
    ));

  describe("an event that cannot be decoded", () => {
    it("stops that projection just before it, reports it, and leaves other projections running", () =>
      runWithLogAndDatabase(
        Effect.gen(function* () {
          yield* setUp;
          const a = stream();
          yield* appendTo(a, renamed("x"), marker(), brokenRename, renamed("x"), marker());
          const runner = yield* makeProjectionRunner({ projections: [titles, markers] });
          yield* runner.catchUp;

          // Everything before the bad event is applied and committed; nothing after it.
          expect(yield* seen).toEqual([1]);
          expect(yield* checkpoint("titles")).toBe(2);
          const status = yield* position(runner, "titles");
          expect(status.position).toBe(2);
          expect(status.failure).toMatchObject({
            _tag: "ProjectionFailure",
            projection: "titles",
            globalSeq: 3,
            eventType: "SessionRenamed",
            streamId: a,
          });

          // The other projection does not want that event and is unaffected.
          expect(yield* markerSeqs).toEqual([2, 5]);
          expect((yield* position(runner, "markers")).position).toBe(5);

          // More events do not get it past the bad one.
          yield* appendTo(a, renamed("x"));
          yield* runner.catchUp;
          expect(yield* seen).toEqual([1]);

          // Waiting for a stopped projection would be pointless: this answers at once, and says no.
          const started = Date.now();
          expect(yield* runner.caughtUpTo(6, "5 seconds")).toBe(false);
          expect(Date.now() - started).toBeLessThan(1000);

          // A restart tries again from the same place and stops again, without re-applying.
          const restarted = yield* makeProjectionRunner({ projections: [titles, markers] });
          yield* restarted.catchUp;
          expect(yield* seen).toEqual([1]);
          expect((yield* position(restarted, "titles")).failure?.globalSeq).toBe(3);
        }),
      ));

    it("also stops on an event written with a newer schema version than the code knows", () =>
      runWithLogAndDatabase(
        Effect.gen(function* () {
          yield* setUp;
          const fromTheFuture: NewEvent = { ...renamed("x"), meta: { schemaVersion: 2, cause } };
          yield* appendTo(stream(), fromTheFuture, renamed("x"));
          const runner = yield* makeProjectionRunner({ projections: [titles] });
          yield* runner.catchUp;
          expect(yield* seen).toEqual([]);
          expect((yield* position(runner, "titles")).failure?.message).toContain("newer");
        }),
      ));
  });

  it("an event its handler refuses stops the projection the same way, with earlier events kept", () =>
    runWithLogAndDatabase(
      Effect.gen(function* () {
        yield* setUp;
        yield* appendTo(stream(), renamed("x"), renamed("y"), renamed("refuse"), renamed("x"));
        const runner = yield* makeProjectionRunner({ projections: [titles] });
        yield* runner.catchUp;
        expect(yield* seen).toEqual([1, 2]);
        expect(yield* counts).toEqual({ x: 1, y: 1 });
        expect(yield* checkpoint("titles")).toBe(2);
        expect((yield* position(runner, "titles")).failure).toMatchObject({ globalSeq: 3, message: "refused" });
      }),
    ));

  describe("the background loop", () => {
    /** Build the runner layer in a scope of its own, so the test can stop it. */
    const startRunner = (options: {
      readonly pollInterval: Duration.Input;
      readonly store?: EventStore["Service"];
      readonly projections?: ReadonlyArray<Projection>;
      readonly maxRetries?: number;
    }) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const layer = ProjectionRunner.layer({
          projections: options.projections ?? [titles],
          pollInterval: options.pollInterval,
          ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
        });
        const context = yield* Layer.buildWithScope(
          options.store ? layer.pipe(Layer.provide(Layer.succeed(EventStore, options.store))) : layer,
          scope,
        );
        return { runner: Context.get(context, ProjectionRunner), stop: Scope.close(scope, Exit.void) };
      });

    /** Poll the status without `caughtUpTo`, which would itself wake the runner. */
    const waitForPosition = (runner: ProjectionRunner["Service"], target: number) =>
      Effect.gen(function* () {
        for (let i = 0; i < 100; i++) {
          if ((yield* position(runner, "titles")).position >= target) return true;
          yield* Effect.sleep("20 millis");
        }
        return false;
      });

    it("wakes on the store's appended signal", () =>
      runWithLogAndDatabase(
        Effect.gen(function* () {
          yield* setUp;
          // A poll interval far longer than the test: only the signal can wake it.
          const { runner, stop } = yield* startRunner({ pollInterval: "1 hour" });
          // Let the loop finish its first look at the empty log and start waiting.
          yield* Effect.sleep("200 millis");
          const seq = yield* appendTo(stream(), renamed("x"));
          expect(yield* waitForPosition(runner, seq)).toBe(true);
          expect(yield* counts).toEqual({ x: 1 });
          yield* stop;
        }),
      ));

    /** Throws on a title of "boom", as buggy handler code would. */
    const fragile = defineProjection(coreEvents, {
      name: "fragile",
      tables: ["toy_seen"],
      handlers: {
        SessionRenamed: (event) =>
          Effect.gen(function* () {
            if (event.payload.title === "boom") throw new Error("handler bug");
            const sql = yield* SqlClient;
            yield* sql`insert into toy_seen (seq) values (${event.globalSeq})`;
          }),
      },
    });

    const waitForFailure = (runner: ProjectionRunner["Service"], name: string) =>
      Effect.gen(function* () {
        for (let i = 0; i < 150; i++) {
          const status = yield* position(runner, name);
          if (status.failure) return status;
          yield* Effect.sleep("20 millis");
        }
        return yield* position(runner, name);
      });

    it("a handler that throws stops only its own projection, and says so", () =>
      runWithLogAndDatabase(
        Effect.gen(function* () {
          yield* setUp;
          const { runner, stop } = yield* startRunner({ projections: [fragile, markers], pollInterval: "50 millis" });
          const a = stream();
          yield* appendTo(a, renamed("fine"), renamed("boom"));
          const failed = yield* waitForFailure(runner, "fragile");
          expect(failed.failure?.message).toContain("handler bug");
          // The other projection in the same runner keeps applying events.
          const later = yield* appendTo(stream(), marker());
          for (let i = 0; i < 100 && (yield* position(runner, "markers")).position < later; i++) {
            yield* Effect.sleep("20 millis");
          }
          expect((yield* position(runner, "markers")).position).toBe(later);
          expect(yield* markerSeqs).toEqual([later]);
          yield* stop;
        }),
      ));

    it("an error that keeps coming back stops the projection after a bounded number of tries", () =>
      runWithLogAndDatabase(
        Effect.gen(function* () {
          yield* setUp;
          const sql = yield* SqlClient;
          yield* appendTo(stream(), renamed("y"));
          // Every attempt to count "y" fails in the database.
          yield* sql`alter table toy_titles add constraint no_y check (title <> 'y')`;
          const { runner, stop } = yield* startRunner({ pollInterval: "20 millis", maxRetries: 3 });
          const failed = yield* waitForFailure(runner, "titles");
          expect(failed.failure?.message).toMatch(/gave up after 3 failed attempts/);
          expect(failed.position).toBe(0);
          expect(yield* seen).toEqual([]);
          yield* stop;
        }),
      ));

    it("polls, so a missed signal only delays it", () =>
      runWithLogAndDatabase(
        Effect.gen(function* () {
          yield* setUp;
          const store = yield* EventStore;
          // A store whose signal never fires.
          const { runner, stop } = yield* startRunner({
            pollInterval: "50 millis",
            store: { ...store, appended: Stream.never },
          });
          yield* Effect.sleep("100 millis");
          const seq = yield* appendTo(stream(), renamed("x"), renamed("x"));
          expect(yield* waitForPosition(runner, seq)).toBe(true);
          expect(yield* counts).toEqual({ x: 2 });
          yield* stop;
        }),
      ));

    it("stops with its scope, and a later runner carries on from where it was", () =>
      runWithLogAndDatabase(
        Effect.gen(function* () {
          yield* setUp;
          const a = stream();
          const first = yield* startRunner({ pollInterval: "20 millis" });
          yield* appendTo(a, renamed("x"), renamed("x"));
          expect(yield* first.runner.caughtUpTo(2)).toBe(true);
          yield* first.stop;

          // Nothing is running: the log grows and the tables do not.
          const seq = yield* appendTo(a, renamed("x"), renamed("y"));
          yield* Effect.sleep("200 millis");
          expect(yield* counts).toEqual({ x: 2 });
          const started = Date.now();
          expect(yield* first.runner.caughtUpTo(seq, "300 millis")).toBe(false);
          expect(Date.now() - started).toBeGreaterThanOrEqual(290);

          const second = yield* startRunner({ pollInterval: "20 millis" });
          expect(yield* second.runner.caughtUpTo(seq)).toBe(true);
          expect(yield* counts).toEqual({ x: 3, y: 1 });
          expect(yield* seen).toEqual([1, 2, 3, 4]);
          yield* second.stop;
        }),
      ));
  });
});
