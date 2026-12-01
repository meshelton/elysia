import {
  coreEventDefinitions,
  invalidModule,
  makeRegistry,
  newId,
  SessionRenamed,
  type DecodedEvent,
  type StoredEvent,
} from "@smash-clips/core";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { Scored, stubEvents, stubModule } from "../src/index.ts";

// What a deployment with the stub installed decodes events with.
const registry = makeRegistry([...coreEventDefinitions, ...stubEvents]);

/** An event as it would come back out of the log. */
const stored = (type: string, payload: unknown, version: number): StoredEvent => ({
  globalSeq: version,
  streamId: `session/${newId()}`,
  version,
  type,
  payload,
  meta: { schemaVersion: 1, cause: { _tag: "System" } },
  at: "2026-11-30T20:00:00.000Z",
});

describe("the stub module", () => {
  it("follows the module interface's rules", () => {
    expect(invalidModule(stubModule)).toBeUndefined();
    expect(stubModule.id).toBe("stub");
    expect(stubModule.modes).toHaveLength(1);
    expect(stubModule.events.map((event) => event.type)).toEqual(["stub/Scored"]);
  });

  it("has events that are written and read back through a registry of core events plus its own", async () => {
    const trackId = newId();
    const made = registry.make(Scored, { at: 12.5, trackId, points: 3 }, { cause: { _tag: "System" } });
    expect(made).toMatchObject({ type: "stub/Scored", meta: { schemaVersion: 1 } });
    const decoded = await Effect.runPromise(registry.decode(stored(made.type, made.payload, 1)));
    expect(decoded.type).toBe("stub/Scored");
    expect(decoded.payload).toEqual({ at: 12.5, trackId, points: 3 });
    // Core events still decode through the same registry.
    const renamed = await Effect.runPromise(registry.decode(stored("SessionRenamed", { title: "Friday" }, 2)));
    expect(renamed.payload).toEqual({ title: "Friday" });
  });

  it("has events the core registry alone does not know, and rejects a bad payload", async () => {
    const failed = async (effect: Effect.Effect<unknown, unknown>) => (await Effect.runPromise(Effect.flip(effect))) as { message: string };
    const good = { at: 1, trackId: newId(), points: 1 };
    const coreOnly = makeRegistry(coreEventDefinitions);
    expect((await failed(coreOnly.decode(stored("stub/Scored", good, 1)))).message).toBe("unknown event type");
    for (const bad of [{ ...good, points: 0 }, { ...good, at: -1 }, { ...good, trackId: "player-1" }, { at: 1 }]) {
      await failed(registry.decode(stored("stub/Scored", bad, 1)));
    }
  });

  it("turns its score events into highlights, in timeline order, and ignores everything else", async () => {
    const [ann, bo] = [newId(), newId()];
    const decode = (type: string, payload: unknown, version: number) =>
      Effect.runPromise(registry.decode(stored(type, payload, version))) as Promise<DecodedEvent>;
    const events = [
      await decode("stub/Scored", { at: 40, trackId: bo, points: 2 }, 1),
      await decode(SessionRenamed.type, { title: "Friday" }, 2),
      await decode("stub/Scored", { at: 15.5, trackId: ann, points: 1 }, 3),
    ];
    expect(stubModule.highlights(events)).toEqual([
      { at: 15.5, label: "Scored 1 point", trackIds: [ann] },
      { at: 40, label: "Scored 2 points", trackIds: [bo] },
    ]);
    expect(stubModule.highlights([events[1]!])).toEqual([]);
    expect(stubModule.highlights([])).toEqual([]);
  });
});
