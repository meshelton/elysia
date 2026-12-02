import { newId } from "@smash-clips/core";
import { describe, expect, it } from "vitest";
import { draftToFact, toNewEvents, type Decision } from "../src/domain/decision.ts";
import { decide, evolve, initial, type MatchCommand, type MatchState } from "../src/domain/match.ts";

const matchId = newId();
const sessionId = newId();
const start = (startedAt = 120): MatchCommand => ({ type: "start", matchId, sessionId, startedAt });
const end = (endedAt = 300): MatchCommand => ({ type: "end", endedAt });
const cut = (from = 120, to = 300, file = `sessions/${sessionId}/matches/${matchId}.mp4`): MatchCommand => ({
  type: "recordCut",
  matchId,
  sessionId,
  file,
  from,
  to,
  madeAt: new Date("2026-12-02T21:00:00.000Z"),
});

/** The state after these commands, each of which must be accepted. */
const after = (...commands: ReadonlyArray<MatchCommand>): MatchState =>
  commands.reduce((state, command) => {
    const decision = decide(state, command);
    if (decision._tag !== "Accepted") throw new Error(`${command.type} was not accepted: ${JSON.stringify(decision)}`);
    return decision.events.map(draftToFact).reduce(evolve, state);
  }, initial);

const rejected = expect.objectContaining({ _tag: "Rejected" });

/** The payload of the single event a decision records. */
const payloadOf = (decision: Decision) => {
  if (decision._tag !== "Accepted" || decision.events.length !== 1) throw new Error(`expected one event: ${JSON.stringify(decision)}`);
  return { type: decision.events[0]!.definition.type, payload: decision.events[0]!.payload };
};

describe("match: evolve", () => {
  it("follows a match from started to ended, remembering when it started", () => {
    let state = evolve(initial, { type: "MatchStarted", payload: { matchId, sessionId, startedAt: 42 } });
    expect(state).toEqual({ status: "started", startedAt: 42 });
    state = evolve(state, { type: "MatchEnded", payload: { endedAt: 99 } });
    expect(state).toEqual({ status: "ended", startedAt: 42 });
  });

  it("does not let a second MatchStarted reset the match", () => {
    const ended = after(start(42), end(99));
    expect(evolve(ended, { type: "MatchStarted", payload: { matchId, sessionId, startedAt: 500 } })).toBe(ended);
  });

  it("ignores events that decide nothing, and events on a stream that never started", () => {
    const started = after(start());
    expect(evolve(started, { type: "PlayerIdentified", payload: { playerId: newId() } })).toBe(started);
    expect(evolve(started, { type: "MatchCorrected", payload: { correctedByUserId: "u", fields: {} } })).toBe(started);
    expect(evolve(initial, { type: "MatchEnded", payload: { endedAt: 5 } })).toEqual({ status: "absent" });
  });
});

describe("match: decide", () => {
  it("starts a match, leaving mode out when there is none", () => {
    expect(payloadOf(decide(initial, start(120)))).toEqual({ type: "MatchStarted", payload: { matchId, sessionId, startedAt: 120 } });
    expect(payloadOf(decide(initial, { ...start(120), mode: "doubles" } as MatchCommand)).payload).toEqual({
      matchId,
      sessionId,
      startedAt: 120,
      mode: "doubles",
    });
  });

  it("accepts a match that starts with the session, and rejects one before it", () => {
    expect(payloadOf(decide(initial, start(0))).type).toBe("MatchStarted");
    expect(decide(initial, start(-0.001))).toEqual(rejected);
    expect(decide(initial, start(Number.NaN))).toEqual(rejected);
  });

  it("rejects starting a match that exists, started or ended", () => {
    expect(decide(after(start()), start())).toEqual(rejected);
    expect(decide(after(start(), end()), start())).toEqual(rejected);
  });

  it("ends a started match with no outcome", () => {
    expect(payloadOf(decide(after(start(120)), end(300)))).toEqual({ type: "MatchEnded", payload: { endedAt: 300 } });
  });

  it("rejects an end that is not after the start", () => {
    const started = after(start(120));
    expect(decide(started, end(120))).toEqual(rejected);
    expect(decide(started, end(119.9))).toEqual(rejected);
    expect(decide(started, end(Number.NaN))).toEqual(rejected);
    expect(payloadOf(decide(started, end(120.1))).type).toBe("MatchEnded");
  });

  it("rejects ending an ended match", () => {
    expect(decide(after(start(), end()), end(400))).toEqual(rejected);
  });

  it("answers NotFound when ending a match that does not exist", () => {
    expect(decide(initial, end())).toEqual({ _tag: "NotFound" });
  });

  it("leaves an infinite time to the schema, which refuses it with a reason", () => {
    const decision = decide(initial, start(Number.POSITIVE_INFINITY));
    if (decision._tag !== "Accepted") throw new Error("expected the rules to accept; the schema is what refuses");
    expect(toNewEvents(decision.events, { cause: { _tag: "System" } })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("MatchStarted"),
    });
  });
});

describe("match: its cut", () => {
  it("records the file an ended match was cut into, with the stretch it holds", () => {
    expect(payloadOf(decide(after(start(120), end(300)), cut()))).toEqual({
      type: "MatchCutMade",
      payload: { matchId, sessionId, file: `sessions/${sessionId}/matches/${matchId}.mp4`, from: 120, to: 300, madeAt: "2026-12-02T21:00:00.000Z" },
    });
    // A later cut of the same match is recorded too; the newest is the one shown.
    expect(payloadOf(decide(after(start(120), end(300), cut()), cut(121, 300))).type).toBe("MatchCutMade");
    // It changes nothing else about the match.
    expect(after(start(120), end(300), cut())).toEqual({ status: "ended", startedAt: 120 });
  });

  it("refuses a cut of a match still being played, an empty stretch and no file, and knows no cut of no match", () => {
    expect(decide(after(start()), cut())).toEqual(rejected);
    expect(decide(after(start(), end()), cut(300, 300))).toEqual(rejected);
    expect(decide(after(start(), end()), cut(-1, 300))).toEqual(rejected);
    expect(decide(after(start(), end()), cut(120, Number.NaN))).toEqual(rejected);
    expect(decide(after(start(), end()), cut(120, 300, ""))).toEqual(rejected);
    expect(decide(initial, cut())).toEqual({ _tag: "NotFound" });
  });
});
