// What phase 6 added to the plain rules: corrections on a match, a session becoming a module's, and
// commands on streams that also hold a game module's events.
import { MatchCorrected, MatchStarted, SessionModuleSet, Timestamp, newId } from "@smash-clips/core";
import { KO } from "@smash-clips/module-smash";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { execute, fold, toNewEvents, type Fact } from "../src/domain/index.ts";
import { matchLogic } from "../src/domain/match.ts";
import { sessionLogic } from "../src/domain/session.ts";
import type { EventStoreShape } from "../src/services/EventStore.ts";
import { makeEventStoreMemory } from "../src/testing/EventStoreMemory.ts";

const matchId = newId();
const sessionId = newId();
const started: Fact = { type: "MatchStarted", payload: { matchId, sessionId, startedAt: 10, runId: "live" } };

describe("correcting a match", () => {
  it("records who corrected what, for a match that exists, started by hand or by a detector", () => {
    const state = fold(matchLogic, [started, { type: "MatchEnded", payload: { endedAt: 90, runId: "live" } }]);
    const decision = matchLogic.decide(state, { type: "correct", correctedByUserId: "u-1", fields: { mode: "ffa", "smash/stage": "battlefield" } });
    expect(decision).toMatchObject({ _tag: "Accepted" });
    if (decision._tag !== "Accepted") return;
    expect(decision.events.map((event) => [event.definition, event.payload])).toEqual([
      [MatchCorrected, { correctedByUserId: "u-1", fields: { mode: "ffa", "smash/stage": "battlefield" } }],
    ]);
  });

  it("is not found for a match that does not exist, and refused when it changes nothing", () => {
    expect(matchLogic.decide(matchLogic.initial, { type: "correct", correctedByUserId: "u", fields: { deleted: true } })).toEqual({ _tag: "NotFound" });
    expect(matchLogic.decide(fold(matchLogic, [started]), { type: "correct", correctedByUserId: "u", fields: {} })).toMatchObject({ _tag: "Rejected" });
  });
});

describe("a session becoming a module's", () => {
  const session = (moduleId?: string): Fact => ({
    type: "SessionStarted",
    payload: { sessionId, title: "Friday", startedAt: Timestamp.make("2026-11-27T20:00:00.000Z"), ...(moduleId === undefined ? {} : { moduleId }) },
  });

  it("is recorded once, and refused for a session that is another game's", () => {
    const plain = fold(sessionLogic, [session()]);
    const decision = sessionLogic.decide(plain, { type: "setModule", moduleId: "smash" });
    expect(decision._tag === "Accepted" && decision.events.map((event) => [event.definition, event.payload])).toEqual([[SessionModuleSet, { moduleId: "smash" }]]);
    const set = fold(sessionLogic, [session(), { type: "SessionModuleSet", payload: { moduleId: "smash" } }]);
    expect(sessionLogic.decide(set, { type: "setModule", moduleId: "smash" })).toEqual({ _tag: "Accepted", events: [] });
    expect(sessionLogic.decide(fold(sessionLogic, [session("smash")]), { type: "setModule", moduleId: "smash" })).toEqual({ _tag: "Accepted", events: [] });
    expect(sessionLogic.decide(set, { type: "setModule", moduleId: "factorio" })).toMatchObject({ _tag: "Rejected", reason: 'the session already belongs to the module "smash"' });
    expect(sessionLogic.decide(sessionLogic.initial, { type: "setModule", moduleId: "smash" })).toEqual({ _tag: "NotFound" });
  });
});

describe("commands on a stream that holds a module's events", () => {
  it("pass over them, and still append at the stream's real version", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const store: EventStoreShape = yield* makeEventStoreMemory;
        const cause = { _tag: "System" } as const;
        const events = toNewEvents(
          [
            { definition: MatchStarted, payload: started.payload },
            { definition: KO, payload: { at: 40, port: 2, runId: "live" } },
            { definition: KO, payload: { at: 70, port: 1, runId: "live" } },
          ],
          { cause },
        );
        if (!events.ok) throw new Error(events.reason);
        yield* store.append(`match/${matchId}`, 0, events.events);
        yield* execute(store, "match", matchId, matchLogic, { type: "end", endedAt: 95 }, { cause });
        yield* execute(store, "match", matchId, matchLogic, { type: "correct", correctedByUserId: "u", fields: { deleted: true } }, { cause });
        const stream = yield* store.readStream(`match/${matchId}`);
        expect(stream.map((event) => [event.version, event.type])).toEqual([
          [1, "MatchStarted"], [2, "smash/KO"], [3, "smash/KO"], [4, "MatchEnded"], [5, "MatchCorrected"],
        ]);
      }),
    ));
});
