/**
 * An event store that lives in memory, for tests and small tools. It follows
 * the same rules as the Postgres one and passes the same contract tests
 * (`eventStoreContract.ts`).
 */
import type { NewEvent, StoredEvent } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { EventStore, VersionConflict, type AppendResult, type EventStoreShape } from "../services/EventStore.ts";

export const makeEventStoreMemory = Effect.gen(function* () {
  const log: StoredEvent[] = [];
  const keys = new Map<string, Set<string>>();
  const versions = new Map<string, number>();
  const appended = yield* PubSub.sliding<void>(1);

  const append: EventStoreShape["append"] = (streamId, expectedVersion, events) =>
    Effect.suspend((): Effect.Effect<AppendResult, VersionConflict> => {
      const seen = keys.get(streamId);
      const repeated = events.some((e: NewEvent) => e.meta.idempotencyKey !== undefined && seen?.has(e.meta.idempotencyKey));
      if (repeated) return Effect.succeed({ events: [], duplicate: true });
      const actualVersion = versions.get(streamId) ?? 0;
      if (actualVersion !== expectedVersion) {
        return Effect.fail(new VersionConflict({ streamId, expectedVersion, actualVersion }));
      }
      const at = new Date().toISOString();
      const stored = events.map(
        (event, i): StoredEvent => ({
          ...event,
          // Copy, so later changes to the caller's objects cannot alter the log.
          payload: structuredClone(event.payload),
          globalSeq: log.length + i + 1,
          streamId,
          version: actualVersion + i + 1,
          at,
        }),
      );
      log.push(...stored);
      versions.set(streamId, actualVersion + stored.length);
      for (const event of events) {
        if (event.meta.idempotencyKey !== undefined) {
          keys.set(streamId, (keys.get(streamId) ?? new Set()).add(event.meta.idempotencyKey));
        }
      }
      return PubSub.publish(appended, undefined).pipe(Effect.as({ events: stored, duplicate: false }));
    });

  return {
    append,
    readStream: (streamId, options) =>
      Effect.sync(() =>
        log.filter((e) => e.streamId === streamId && e.version > (options?.afterVersion ?? 0)),
      ),
    readAll: ({ after, limit }) => Effect.sync(() => log.filter((e) => e.globalSeq > after).slice(0, limit)),
    head: Effect.sync(() => log.length),
    appended: Stream.fromPubSub(appended),
  } satisfies EventStoreShape;
});

export const EventStoreMemory: Layer.Layer<EventStore> = Layer.effect(EventStore, makeEventStoreMemory);
