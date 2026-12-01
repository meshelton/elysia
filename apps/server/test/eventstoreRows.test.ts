import { describe, expect, it } from "vitest";
import { clampLimit, encodeEvents, idempotencyKeys, toStoredEvent } from "../src/eventstore/rows.ts";

const cause = { _tag: "System" } as const;
const event = (idempotencyKey?: string, ...payload: [unknown?]) => ({
  type: "Thing",
  // A rest parameter, so a test can pass undefined and have it stay undefined.
  payload: payload.length > 0 ? payload[0] : { n: 1 },
  meta: { schemaVersion: 1, cause, ...(idempotencyKey ? { idempotencyKey } : {}) },
});

describe("event store rows", () => {
  it("turns a row into a stored event, with the bigint position as a number", () => {
    expect(
      toStoredEvent({
        seq: "42",
        stream: "session/a",
        version: 3,
        type: "Thing",
        payload: { n: 1 },
        meta: { schemaVersion: 1, cause },
        at: "2026-11-30T12:00:00.000Z",
      }),
    ).toEqual({
      globalSeq: 42,
      streamId: "session/a",
      version: 3,
      type: "Thing",
      payload: { n: 1 },
      meta: { schemaVersion: 1, cause },
      at: "2026-11-30T12:00:00.000Z",
    });
  });

  it("collects each idempotency key once and skips events without one", () => {
    expect(idempotencyKeys([event("a"), event(), event("b"), event("a")])).toEqual(["a", "b"]);
    expect(idempotencyKeys([event()])).toEqual([]);
  });

  it("encodes a missing payload as JSON null, so the row still has a payload", () => {
    expect(JSON.parse(encodeEvents([event(undefined, undefined)]))).toEqual([
      { type: "Thing", payload: null, meta: { schemaVersion: 1, cause } },
    ]);
  });

  it("never hands SQL a negative or fractional limit", () => {
    expect([clampLimit(10), clampLimit(2.9), clampLimit(-1), clampLimit(Number.NaN), clampLimit(Infinity)]).toEqual([
      10, 2, 0, 0, 0,
    ]);
  });
});
