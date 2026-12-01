/** Shared by the projection tests: a fresh database, an in-memory log, and a way to append to it. */
import * as PgClient from "@effect/sql-pg/PgClient";
import type { NewEvent } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type { SqlClient } from "effect/sql/SqlClient";
import { EventStore } from "../services/EventStore.ts";
import { EventStoreMemory } from "../testing/EventStoreMemory.ts";
import { freshDatabase } from "../testing/postgres.ts";

/** A layer over a new, empty database. Call once per test (or per database a test needs). */
export const freshSql = () => PgClient.layer({ url: Redacted.make(freshDatabase().url) });

/** Run a test body against an empty database and an empty in-memory log. */
export const runWithLogAndDatabase = <A, E>(effect: Effect.Effect<A, E, SqlClient | EventStore>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(Layer.mergeAll(freshSql(), EventStoreMemory))));

/** Append at the stream's current version. Returns the last event's `globalSeq`. */
export const appendTo = (streamId: string, ...events: ReadonlyArray<NewEvent>) =>
  Effect.gen(function* () {
    const store = yield* EventStore;
    const version = (yield* store.readStream(streamId)).length;
    const result = yield* store.append(streamId, version, events);
    return result.events[result.events.length - 1]!.globalSeq;
  });
