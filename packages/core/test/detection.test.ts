import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  DetectionRunSuperseded,
  MatchCorrected,
  MatchDetected,
  MatchEnded,
  MatchStarted,
  around,
  defineEvent,
  emptyDetectionLog,
  eventDraft,
  evolveDetectionLog,
  evolveMatchRuns,
  inTimeOrder,
  initialMatchRuns,
  makeMemoryDetection,
  matchIdFor,
  matchSummary,
  newId,
  observationKey,
  planSupersession,
  runsToSupersede,
  type DetectionLog,
  type Id,
  type MatchDetection,
  type MatchRunsState,
} from "../src/index.ts";

const feed = newId();
const found = (runId: string, startedAt: number, matchId: Id = newId(), feedId: Id = feed) => ({ matchId, runId, feedId, startedAt });
const logOf = (...detected: ReadonlyArray<ReturnType<typeof found>>): DetectionLog => ({ detected, superseded: [] });

/** The smallest rules there are: a "start" starts a match, a "point" is recorded on the match going on. */
const Point = defineEvent("darts/Point", { schema: Schema.Struct({ at: Schema.Finite, runId: Schema.String }) });
const darts: MatchDetection<MatchRunsState> = {
  initial: initialMatchRuns,
  evolve: evolveMatchRuns,
  sameStartSeconds: 10,
  decide: ({ observation, current, runId, sessionId }) => {
    if (observation.kind === "start") {
      return [{ _tag: "NewMatch", startedAt: observation.at, events: (matchId) => [eventDraft(MatchStarted, { matchId, sessionId, startedAt: observation.at, runId })] }];
    }
    if (observation.kind === "end" && current !== undefined) {
      return [{ _tag: "OnMatch", matchId: current.matchId, events: [eventDraft(MatchEnded, { endedAt: observation.at, runId })] }];
    }
    return current === undefined ? [] : [{ _tag: "OnMatch", matchId: current.matchId, events: [eventDraft(Point, { at: observation.at, runId })] }];
  },
};
const obs = (kind: string, at: number) => ({ kind, at, data: {} });

describe("the detection log", () => {
  it("folds what each run found and which runs were replaced", () => {
    const a = found("live", 10);
    let log = evolveDetectionLog(emptyDetectionLog, { type: MatchDetected.type, payload: a });
    log = evolveDetectionLog(log, { type: DetectionRunSuperseded.type, payload: { runId: "live", supersededByRunId: "offline" } });
    log = evolveDetectionLog(log, { type: DetectionRunSuperseded.type, payload: { runId: "live", supersededByRunId: "offline" } });
    log = evolveDetectionLog(log, { type: "SomethingElse", payload: {} });
    expect(log).toEqual({ detected: [a], superseded: ["live"] });
  });

  it("files a moment under the match its run found starting last before it, on the same feed", () => {
    const log = logOf(found("live", 300), found("live", 100), found("offline", 150), found("live", 200, newId(), newId()));
    expect(around(log, "live", feed, 250)).toMatchObject({ starts: [100, 300], current: { startedAt: 100 }, next: { startedAt: 300 } });
    expect(around(log, "live", feed, 300).current?.startedAt).toBe(300);
    expect(around(log, "live", feed, 50)).toEqual({ starts: [100, 300], next: log.detected[1] });
    expect(around(log, "nobody", feed, 50)).toEqual({ starts: [] });
  });

  it("gives a match found again by another run the id it had, the nearest within the tolerance", () => {
    const [a, b] = [found("live", 100), found("live", 112)];
    const log = logOf(a, b);
    expect(matchIdFor(log, "offline", 107, 10, newId)).toBe(b.matchId);
    expect(matchIdFor(log, "offline", 104, 10, newId)).toBe(a.matchId);
    const fresh = newId();
    expect(matchIdFor(log, "offline", 130, 10, () => fresh)).toBe(fresh);
    // A run's own matches are never merged into each other.
    expect(matchIdFor(log, "live", 101, 10, () => fresh)).toBe(fresh);
    // One id is not given to two matches of the same run.
    const taken = logOf(a, found("offline", 99, a.matchId));
    expect(matchIdFor(taken, "offline", 103, 10, () => fresh)).toBe(fresh);
    // A replaced run's matches still lend their ids.
    expect(matchIdFor({ ...log, superseded: ["live"] }, "offline-2", 100, 10, () => fresh)).toBe(a.matchId);
  });

  it("orders a batch by time and keeps the order of one instant", () => {
    const batch = [obs("b", 2), obs("first", 1), obs("second", 1), obs("a", 0.5)];
    expect(inTimeOrder(batch).map((each) => each.kind)).toEqual(["a", "first", "second", "b"]);
  });

  it("builds the idempotency key from run, feed, time and kind, and a part when asked", () => {
    expect(observationKey("live", "f", obs("go", 132.4))).toBe("live:f:132.400:go");
    expect(observationKey("live", "f", obs("ko", 1), "3")).toBe("live:f:1.000:ko:3");
  });
});

describe("supersession", () => {
  it("replaces every other run, on the log and on each match that run found, once", () => {
    const [a, b] = [found("live", 100), found("live", 300)];
    const again = found("offline", 101, a.matchId);
    const log = logOf(a, b, again);
    expect(runsToSupersede(log, "offline")).toEqual(["live"]);
    const plan = planSupersession(log, "offline");
    expect(plan.detection.map((draft) => draft.payload)).toEqual([{ runId: "live", supersededByRunId: "offline" }]);
    expect(plan.matches.map((each) => each.matchId)).toEqual([a.matchId, b.matchId]);
    expect(planSupersession({ ...log, superseded: ["live"] }, "offline")).toEqual({ detection: [], matches: [] });
    // A run that was itself replaced replaces nothing.
    expect(planSupersession({ ...log, superseded: ["offline"] }, "offline")).toEqual({ detection: [], matches: [] });
  });
});

describe("a match's runs", () => {
  const matchId = newId();
  const sessionId = newId();
  const fold = (...events: ReadonlyArray<{ type: string; payload: unknown }>) => events.reduce(evolveMatchRuns, initialMatchRuns);
  const started = (runId: string | undefined, startedAt: number, mode?: string) => ({
    type: MatchStarted.type,
    payload: { matchId, sessionId, startedAt, ...(mode === undefined ? {} : { mode }), ...(runId === undefined ? {} : { runId }) },
  });
  const ended = (runId: string | undefined, endedAt: number) => ({ type: MatchEnded.type, payload: { endedAt, ...(runId === undefined ? {} : { runId }) } });
  const superseded = (runId: string) => ({ type: DetectionRunSuperseded.type, payload: { runId, supersededByRunId: "x" } });
  const corrected = (fields: Record<string, unknown>) => ({ type: MatchCorrected.type, payload: { correctedByUserId: "u", fields } });

  it("shows a match started by hand as before", () => {
    expect(matchSummary(fold(started(undefined, 5, "1v1"), ended(undefined, 65)))).toEqual({ matchId, sessionId, startedAt: 5, endedAt: 65, mode: "1v1" });
    expect(matchSummary(initialMatchRuns)).toBeUndefined();
  });

  it("shows the newest run's reading, and the older one's again only if it is all that is left", () => {
    const both = fold(started("live", 100), ended("live", 190), started("offline", 101.5, "ffa"), ended("offline", 195));
    expect(matchSummary(both)).toMatchObject({ startedAt: 101.5, endedAt: 195, mode: "ffa" });
    expect(matchSummary(fold(started("live", 100), started("offline", 101.5), superseded("live")))).toMatchObject({ startedAt: 101.5 });
    // Found only by a run that was replaced: no longer a match. Late events of that run are dropped too.
    expect(matchSummary(fold(started("live", 100), superseded("live"), ended("live", 190)))).toBeUndefined();
    expect(matchSummary(fold(superseded("live"), started("live", 100)))).toBeUndefined();
  });

  it("puts a person's corrections on top of whichever run counts, and keeps them across runs", () => {
    const state = fold(started("live", 100, "1v1"), corrected({ mode: "2v2", startedAt: 98, "smash/stage": "x" }), started("offline", 101), superseded("live"), ended("offline", 200));
    expect(matchSummary(state)).toEqual({ matchId, sessionId, startedAt: 98, endedAt: 200, mode: "2v2" });
    expect(matchSummary(fold(started("live", 100), corrected({ deleted: true })))).toBeUndefined();
    expect(matchSummary(fold(started("live", 100), corrected({ deleted: true }), corrected({ deleted: false })))).toBeDefined();
    // An end at or before the start is not shown.
    expect(matchSummary(fold(started("live", 100), ended("live", 150), corrected({ startedAt: 160 })))).toEqual({ matchId, sessionId, startedAt: 160 });
    expect(matchSummary(fold(started("live", 100), corrected({ startedAt: "soon", endedAt: -4 })))).toEqual({ matchId, sessionId, startedAt: 100 });
  });
});

describe("the in-memory detection", () => {
  it("applies a module's rules, ignores repeats, and replaces runs", () => {
    const memory = makeMemoryDetection(darts, { sessionId: newId(), makeId: newId });
    const live = [obs("start", 10), obs("point", 20), obs("end", 30), obs("start", 100), obs("point", 110)];
    expect(memory.observe({ runId: "live", feedId: feed, observations: live }).map((event) => event.type)).toEqual([
      "MatchDetected", "MatchStarted", "darts/Point", "MatchEnded", "MatchDetected", "MatchStarted", "darts/Point",
    ]);
    expect(memory.observe({ runId: "live", feedId: feed, observations: live })).toEqual([]);
    const [first, second] = memory.matchIds();
    expect(matchSummary(memory.state(first!))).toMatchObject({ startedAt: 10, endedAt: 30 });

    memory.observe({ runId: "offline", feedId: feed, observations: [obs("start", 12), obs("end", 33)] });
    expect(memory.matchIds()).toEqual([first, second]);
    expect(matchSummary(memory.state(first!))).toMatchObject({ startedAt: 12, endedAt: 33 });
    memory.supersede("offline");
    expect(matchSummary(memory.state(second!))).toBeUndefined();
    expect(memory.log().superseded).toEqual(["live"]);
    expect(memory.observe({ runId: "live", feedId: feed, observations: [obs("start", 500)] })).toEqual([]);
  });

  it("refuses an event that does not fit its schema, as the real log would", () => {
    const broken: MatchDetection<MatchRunsState> = {
      ...darts,
      decide: ({ observation }) => [{ _tag: "NewMatch", startedAt: observation.at, events: () => [{ definition: MatchEnded, payload: { endedAt: "later" } }] }],
    };
    const memory = makeMemoryDetection(broken, { sessionId: newId(), makeId: newId });
    expect(() => memory.observe({ runId: "live", feedId: feed, observations: [obs("start", 1)] })).toThrow();
  });
});
