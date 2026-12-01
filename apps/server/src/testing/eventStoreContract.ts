/**
 * The rules every event store must follow, as tests. Run them against an
 * implementation with:
 *
 *   eventStoreContract("Postgres", myLayer);
 *
 * `layer` must give each test a store that starts empty.
 */
import { coreEvents, MarkerAdded, newId, SessionRenamed, type NewEvent } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import { EventStore } from "../services/EventStore.ts";

const cause = { _tag: "System" } as const;
const renamed = (title: string, idempotencyKey?: string): NewEvent =>
  coreEvents.make(SessionRenamed, { title }, { cause, ...(idempotencyKey ? { idempotencyKey } : {}) });
const marker = (at: number): NewEvent =>
  coreEvents.make(MarkerAdded, { markerId: newId(), at, label: "m", source: "seed" }, { cause });

export const eventStoreContract = <E>(name: string, layer: Layer.Layer<EventStore, E>) => {
  const run = <A, Err>(effect: Effect.Effect<A, Err, EventStore>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, Err | E>);

  describe(`event store contract: ${name}`, () => {
    it("appends to a new stream and reads it back in order", () =>
      run(
        Effect.gen(function* () {
          const store = yield* EventStore;
          const stream = `session/${newId()}`;
          const result = yield* store.append(stream, 0, [renamed("one"), renamed("two")]);
          expect(result.duplicate).toBe(false);
          expect(result.events.map((e) => e.version)).toEqual([1, 2]);
          const read = yield* store.readStream(stream);
          expect(read.map((e) => e.payload)).toEqual([{ title: "one" }, { title: "two" }]);
          expect(read.map((e) => e.type)).toEqual(["SessionRenamed", "SessionRenamed"]);
          expect(read[0]!.meta).toEqual({ schemaVersion: 1, cause });
          expect(Number.isNaN(Date.parse(read[0]!.at))).toBe(false);
          expect(read[1]!.globalSeq).toBeGreaterThan(read[0]!.globalSeq);
        }),
      ));

    it("continues a stream at its current version", () =>
      run(
        Effect.gen(function* () {
          const store = yield* EventStore;
          const stream = `session/${newId()}`;
          yield* store.append(stream, 0, [renamed("one")]);
          const second = yield* store.append(stream, 1, [renamed("two")]);
          expect(second.events[0]!.version).toBe(2);
          expect((yield* store.readStream(stream, { afterVersion: 1 })).map((e) => e.payload)).toEqual([{ title: "two" }]);
        }),
      ));

    it("rejects an append at the wrong version and writes nothing", () =>
      run(
        Effect.gen(function* () {
          const store = yield* EventStore;
          const stream = `session/${newId()}`;
          yield* store.append(stream, 0, [renamed("one")]);
          for (const wrong of [0, 2, 7]) {
            const exit = yield* Effect.exit(store.append(stream, wrong, [renamed("lost")]));
            expect(Exit.isFailure(exit)).toBe(true);
            const error = yield* Effect.flip(store.append(stream, wrong, [renamed("lost")]));
            expect(error).toMatchObject({ _tag: "VersionConflict", streamId: stream, expectedVersion: wrong, actualVersion: 1 });
          }
          expect(yield* store.readStream(stream)).toHaveLength(1);
        }),
      ));

    it("lets only one of two writers at the same version win", () =>
      run(
        Effect.gen(function* () {
          const store = yield* EventStore;
          const stream = `session/${newId()}`;
          const exits = yield* Effect.all(
            Array.from({ length: 8 }, (_, i) => Effect.exit(store.append(stream, 0, [renamed(`writer ${i}`)]))),
            { concurrency: "unbounded" },
          );
          expect(exits.filter(Exit.isSuccess)).toHaveLength(1);
          expect(yield* store.readStream(stream)).toHaveLength(1);
        }),
      ));

    it("reports a repeated idempotency key as a duplicate and writes nothing", () =>
      run(
        Effect.gen(function* () {
          const store = yield* EventStore;
          const stream = `session/${newId()}`;
          yield* store.append(stream, 0, [renamed("one", "key-1")]);
          // The retry still believes the stream is at version 0: a duplicate, not a conflict.
          const retry = yield* store.append(stream, 0, [renamed("one", "key-1")]);
          expect(retry).toEqual({ events: [], duplicate: true });
          // Also a duplicate when it arrives alongside new events.
          const mixed = yield* store.append(stream, 1, [renamed("two"), renamed("one", "key-1")]);
          expect(mixed.duplicate).toBe(true);
          expect(yield* store.readStream(stream)).toHaveLength(1);
        }),
      ));

    it("scopes idempotency keys to their stream", () =>
      run(
        Effect.gen(function* () {
          const store = yield* EventStore;
          const a = `session/${newId()}`;
          const b = `session/${newId()}`;
          yield* store.append(a, 0, [renamed("a", "same-key")]);
          const other = yield* store.append(b, 0, [renamed("b", "same-key")]);
          expect(other.duplicate).toBe(false);
        }),
      ));

    it("reads the whole log in order, in pages, across streams", () =>
      run(
        Effect.gen(function* () {
          const store = yield* EventStore;
          const a = `session/${newId()}`;
          const b = `clip/${newId()}`;
          yield* store.append(a, 0, [marker(1), marker(2)]);
          yield* store.append(b, 0, [marker(3)]);
          yield* store.append(a, 2, [marker(4)]);
          const all = yield* store.readAll({ after: 0, limit: 100 });
          expect(all.map((e) => (e.payload as { at: number }).at)).toEqual([1, 2, 3, 4]);
          const seqs = all.map((e) => e.globalSeq);
          expect([...seqs].sort((x, y) => x - y)).toEqual(seqs);
          expect(new Set(seqs).size).toBe(4);
          const firstPage = yield* store.readAll({ after: 0, limit: 3 });
          const secondPage = yield* store.readAll({ after: firstPage.at(-1)!.globalSeq, limit: 3 });
          expect([...firstPage, ...secondPage].map((e) => e.globalSeq)).toEqual(seqs);
          expect(yield* store.readAll({ after: seqs.at(-1)!, limit: 10 })).toEqual([]);
        }),
      ));

    it("never lets a reader skip an event while many streams are written at once", () =>
      run(
        Effect.gen(function* () {
          const store = yield* EventStore;
          const seen: number[] = [];
          let last = 0;
          const readNew = Effect.gen(function* () {
            const page = yield* store.readAll({ after: last, limit: 1000 });
            for (const event of page) seen.push(event.globalSeq);
            last = page.at(-1)?.globalSeq ?? last;
          });
          const writers = Effect.all(
            Array.from({ length: 20 }, () =>
              Effect.gen(function* () {
                const stream = `session/${newId()}`;
                for (let version = 0; version < 5; version++) {
                  yield* store.append(stream, version, [marker(version)]);
                  yield* Effect.yieldNow;
                }
              }),
            ),
            { concurrency: "unbounded" },
          );
          const reader = yield* Effect.forkChild(Effect.forever(readNew.pipe(Effect.andThen(Effect.yieldNow))));
          yield* writers;
          yield* Fiber.interrupt(reader);
          yield* readNew;
          // A reader that only ever asks for "after the last one I saw" got every event exactly once.
          expect(seen).toHaveLength(100);
          expect(new Set(seen).size).toBe(100);
          expect([...seen].sort((x, y) => x - y)).toEqual(seen);
        }),
      ));

    it("reports the newest position as its head", () =>
      run(
        Effect.gen(function* () {
          const store = yield* EventStore;
          expect(yield* store.head).toBe(0);
          const first = yield* store.append(`session/${newId()}`, 0, [renamed("one"), renamed("two")]);
          expect(yield* store.head).toBe(first.events.at(-1)!.globalSeq);
          const second = yield* store.append(`clip/${newId()}`, 0, [renamed("three")]);
          expect(yield* store.head).toBe(second.events[0]!.globalSeq);
          // A rejected append does not move it.
          yield* Effect.exit(store.append(`clip/${newId()}`, 3, [renamed("lost")]));
          expect(yield* store.head).toBe(second.events[0]!.globalSeq);
        }),
      ));

    it("signals that something was appended", () =>
      run(
        Effect.gen(function* () {
          const store = yield* EventStore;
          const waiting = yield* Effect.forkChild(Stream.runHead(store.appended));
          // Give the subscription a moment to be in place.
          yield* Effect.sleep("100 millis");
          yield* store.append(`session/${newId()}`, 0, [renamed("one")]);
          const signal = yield* Fiber.join(waiting).pipe(Effect.timeoutOption("5 seconds"));
          expect(signal._tag).toBe("Some");
        }),
      ));

    it("stores payloads as written, including nested data", () =>
      run(
        Effect.gen(function* () {
          const store = yield* EventStore;
          const stream = `session/${newId()}`;
          const payload = { title: "quotes \" and unicode é 日本 and a \n newline" };
          yield* store.append(stream, 0, [coreEvents.make(SessionRenamed, payload, { cause: { _tag: "User", userId: "u1" } })]);
          const [event] = yield* store.readStream(stream);
          expect(event!.payload).toEqual(payload);
          expect(event!.meta.cause).toEqual({ _tag: "User", userId: "u1" });
        }),
      ));
  });
};
