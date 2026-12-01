import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  ClipRequested,
  coreEventDefinitions,
  coreEvents,
  defineEvent,
  makeRegistry,
  MarkerAdded,
  newId,
  parseStreamId,
  SessionStarted,
  streamId,
  timestamp,
  type StoredEvent,
} from "../src/index.ts";

const user = { _tag: "User", userId: "u1" } as const;

const stored = (event: { type: string; payload: unknown; meta: StoredEvent["meta"] }): StoredEvent => ({
  ...event,
  globalSeq: 1,
  streamId: "session/x",
  version: 1,
  at: "2026-11-30T20:00:00.000Z",
});

describe("ids", () => {
  it("makes random UUIDs", () => {
    const ids = new Set(Array.from({ length: 1000 }, newId));
    expect(ids.size).toBe(1000);
    expect([...ids][0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("builds and parses stream ids", () => {
    const id = newId();
    expect(streamId("session", id)).toBe(`session/${id}`);
    expect(parseStreamId(`clip/${id}`)).toEqual({ kind: "clip", id });
    expect(parseStreamId(`nonsense/${id}`)).toBeUndefined();
    expect(parseStreamId("session/not-a-uuid")).toBeUndefined();
    expect(parseStreamId("session")).toBeUndefined();
  });
});

describe("event registry", () => {
  it("round-trips an event through its stored form", async () => {
    const payload = { sessionId: newId(), title: "Friday", startedAt: timestamp(new Date("2026-11-30T20:00:00Z")) };
    const made = coreEvents.make(SessionStarted, payload, { cause: user, idempotencyKey: "k1" });
    expect(made).toEqual({
      type: "SessionStarted",
      payload,
      meta: { schemaVersion: 1, cause: user, idempotencyKey: "k1" },
    });
    const decoded = await Effect.runPromise(coreEvents.decode(stored(made)));
    expect(decoded.type).toBe("SessionStarted");
    expect(decoded.payload).toEqual(payload);
    expect(decoded.globalSeq).toBe(1);
  });

  it("refuses to make an event whose payload breaks its schema", () => {
    expect(() =>
      coreEvents.make(MarkerAdded, { markerId: newId(), at: -1, label: "x", source: "user" }, { cause: user }),
    ).toThrow();
    expect(() =>
      coreEvents.make(SessionStarted, { sessionId: "not-a-uuid" as never, title: "x", startedAt: timestamp() }, { cause: user }),
    ).toThrow();
  });

  it("fails to decode an unknown type or a payload that does not fit", async () => {
    const unknown = stored({ type: "NoSuchEvent", payload: {}, meta: { schemaVersion: 1, cause: user } });
    const exit = await Effect.runPromiseExit(coreEvents.decode(unknown));
    expect(exit._tag).toBe("Failure");
    const broken = stored({ type: "MarkerAdded", payload: { at: "soon" }, meta: { schemaVersion: 1, cause: user } });
    expect((await Effect.runPromiseExit(coreEvents.decode(broken)))._tag).toBe("Failure");
  });

  it("has no two core events with the same type", () => {
    const types = coreEventDefinitions.map((d) => d.type);
    expect(new Set(types).size).toBe(types.length);
    expect(() => makeRegistry([SessionStarted, SessionStarted])).toThrow(/defined twice/);
  });

  it("keeps a clip's cameras to five and inside the frame's reach", () => {
    const base = {
      clipId: newId(),
      sessionId: newId(),
      title: "KO",
      start: 10,
      end: 20,
      requestedByUserId: "u1",
      requestedAt: timestamp(),
    };
    const cam = (x: number) => ({ trackId: newId(), x, y: 0, w: 0.2 });
    const layout = (cams: unknown[]) => ({ cams, audioTrackIds: [] }) as never;
    expect(() => coreEvents.make(ClipRequested, { ...base, layout: layout([cam(0.7)]) }, { cause: user })).not.toThrow();
    expect(() => coreEvents.make(ClipRequested, { ...base, layout: layout([cam(1.5)]) }, { cause: user })).toThrow();
    expect(() =>
      coreEvents.make(ClipRequested, { ...base, layout: layout(Array.from({ length: 6 }, () => cam(0))) }, { cause: user }),
    ).toThrow();
  });
});

describe("upcasting", () => {
  // Version 1 had `name`; version 2 renamed it to `title`; version 3 added `pinned`.
  const Renamed = defineEvent("Renamed", {
    version: 3,
    schema: Schema.Struct({ title: Schema.String, pinned: Schema.Boolean }),
    upcast: {
      1: (old: { name: string }) => ({ title: old.name }),
      2: (old: { title: string }) => ({ ...old, pinned: false }),
    },
  });
  const registry = makeRegistry([Renamed]);
  const decode = (schemaVersion: number, payload: unknown) =>
    Effect.runPromise(registry.decode(stored({ type: "Renamed", payload, meta: { schemaVersion, cause: user } })));

  it("upgrades an old event through every version in between", async () => {
    expect((await decode(1, { name: "Friday" })).payload).toEqual({ title: "Friday", pinned: false });
    expect((await decode(2, { title: "Friday" })).payload).toEqual({ title: "Friday", pinned: false });
    expect((await decode(3, { title: "Friday", pinned: true })).payload).toEqual({ title: "Friday", pinned: true });
  });

  it("writes new events at the current version", () => {
    expect(registry.make(Renamed, { title: "x", pinned: true }, { cause: user }).meta.schemaVersion).toBe(3);
  });

  it("refuses an event written by newer code than is running", async () => {
    const exit = await Effect.runPromiseExit(
      registry.decode(stored({ type: "Renamed", payload: {}, meta: { schemaVersion: 4, cause: user } })),
    );
    expect(exit._tag).toBe("Failure");
  });

  it("refuses a definition with a gap in its upcasters", () => {
    expect(() =>
      defineEvent("Gap", { version: 3, schema: Schema.Struct({}), upcast: { 1: (old: unknown) => old } }),
    ).toThrow(/no upcaster from 2/);
  });
});

describe("an upcaster that throws", () => {
  const Renamed = defineEvent("Renamed", {
    version: 2,
    schema: Schema.Struct({ title: Schema.String }),
    upcast: { 1: (old: { name: string }) => ({ title: old.name.trim() }) },
  });
  const registry = makeRegistry([Renamed]);

  it("fails to decode that event instead of crashing the reader", async () => {
    // A version 1 payload without the field the upcaster reads.
    const exit = await Effect.runPromiseExit(
      registry.decode(stored({ type: "Renamed", payload: {}, meta: { schemaVersion: 1, cause: user } })),
    );
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("EventDecodeError");
    expect(JSON.stringify(exit)).toContain("upcasting failed");
  });
});
