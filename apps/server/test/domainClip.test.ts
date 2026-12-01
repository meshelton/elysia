import { newId } from "@smash-clips/core";
import { describe, expect, it } from "vitest";
import { decide, evolve, initial, MAX_CLIP_SECONDS, type ClipCommand, type ClipState } from "../src/domain/clip.ts";
import { draftToFact, toNewEvents, type Decision } from "../src/domain/decision.ts";

const clipId = newId();
const sessionId = newId();
const request = (start = 10, end = 40, title = "Triple KO"): ClipCommand => ({
  type: "request",
  clipId,
  sessionId,
  title,
  start,
  end,
  layout: { cams: [], audioTrackIds: [] },
  requestedByUserId: "user-1",
  requestedAt: new Date("2026-11-30T21:00:00.000Z"),
});
const complete: ClipCommand = { type: "complete", file: `clips/${clipId}.mp4`, duration: 30, sizeBytes: 1000, width: 1920, height: 1080 };
const fail: ClipCommand = { type: "fail", reason: "ffmpeg exited with 1" };
const remove: ClipCommand = { type: "delete" };

/** The state after these commands, each of which must be accepted. */
const after = (...commands: ReadonlyArray<ClipCommand>): ClipState =>
  commands.reduce((state, command) => {
    const decision = decide(state, command);
    if (decision._tag !== "Accepted") throw new Error(`${command.type} was not accepted: ${JSON.stringify(decision)}`);
    return decision.events.map(draftToFact).reduce(evolve, state);
  }, initial);

const recorded = (decision: Decision) =>
  decision._tag === "Accepted" ? decision.events.map((event) => event.definition.type) : decision;

const rejected = expect.objectContaining({ _tag: "Rejected" });
const notFound = { _tag: "NotFound" };

describe("clip: evolve", () => {
  it("follows a clip through rendering, ready, renamed, public and deleted", () => {
    let state = after(request());
    expect(state).toEqual({ status: "rendering", title: "Triple KO", public: false });
    state = evolve(state, { type: "ClipRendered", payload: { file: "f", duration: 1, sizeBytes: 1, width: 1, height: 1 } });
    expect(state).toEqual({ status: "ready", title: "Triple KO", public: false });
    state = evolve(state, { type: "ClipRenamed", payload: { title: "Better" } });
    state = evolve(state, { type: "ClipVisibilityChanged", payload: { public: true } });
    expect(state).toEqual({ status: "ready", title: "Better", public: true });
    state = evolve(state, { type: "ClipDeleted", payload: {} });
    expect(state).toEqual({ status: "deleted" });
    expect(evolve(state, { type: "ClipRenamed", payload: { title: "back" } })).toEqual({ status: "deleted" });
  });

  it("marks a failed render", () => {
    expect(evolve(after(request()), { type: "ClipFailed", payload: { reason: "x" } })).toMatchObject({ status: "failed" });
  });

  it("ignores events on a stream with no request", () => {
    expect(evolve(initial, { type: "ClipRenamed", payload: { title: "x" } })).toEqual({ status: "absent" });
  });
});

describe("clip: decide", () => {
  it("records a request with its time", () => {
    const decision = decide(initial, request());
    expect(recorded(decision)).toEqual(["ClipRequested"]);
    expect(decision).toMatchObject({
      events: [{ payload: { clipId, sessionId, title: "Triple KO", start: 10, end: 40, requestedByUserId: "user-1", requestedAt: "2026-11-30T21:00:00.000Z" } }],
    });
  });

  it("rejects a request for a clip that exists or was deleted", () => {
    expect(decide(after(request()), request())).toEqual(rejected);
    expect(decide(after(request(), remove), request())).toEqual(rejected);
  });

  it("needs the end to be after the start", () => {
    expect(decide(initial, request(40, 40))).toEqual(rejected);
    expect(decide(initial, request(40, 10))).toEqual(rejected);
    expect(decide(initial, request(Number.NaN, 10))).toEqual(rejected);
    expect(decide(initial, request(10, Number.NaN))).toEqual(rejected);
  });

  it("allows exactly ten minutes and no more", () => {
    expect(MAX_CLIP_SECONDS).toBe(600);
    expect(recorded(decide(initial, request(5, 605)))).toEqual(["ClipRequested"]);
    expect(decide(initial, request(5, 605.5))).toEqual(rejected);
  });

  it("answers NotFound on an empty stream", () => {
    const commands: ClipCommand[] = [complete, fail, { type: "rename", title: "x" }, { type: "setVisibility", public: true }, remove];
    for (const command of commands) expect(decide(initial, command), command.type).toEqual(notFound);
  });

  it("answers NotFound after a delete, except that deleting again does nothing", () => {
    const deleted = after(request(), remove);
    const commands: ClipCommand[] = [complete, fail, { type: "rename", title: "x" }, { type: "setVisibility", public: true }];
    for (const command of commands) expect(decide(deleted, command), command.type).toEqual(notFound);
    expect(recorded(decide(deleted, remove))).toEqual([]);
  });

  it("completes or fails only while rendering", () => {
    expect(recorded(decide(after(request()), complete))).toEqual(["ClipRendered"]);
    expect(recorded(decide(after(request()), fail))).toEqual(["ClipFailed"]);
    for (const state of [after(request(), complete), after(request(), fail)]) {
      expect(decide(state, complete)).toEqual(rejected);
      expect(decide(state, fail)).toEqual(rejected);
    }
  });

  it("renames, changes visibility and deletes in every living state", () => {
    for (const state of [after(request()), after(request(), complete), after(request(), fail)]) {
      expect(recorded(decide(state, { type: "rename", title: "Better" })), state.status).toEqual(["ClipRenamed"]);
      expect(recorded(decide(state, { type: "setVisibility", public: true })), state.status).toEqual(["ClipVisibilityChanged"]);
      expect(recorded(decide(state, remove)), state.status).toEqual(["ClipDeleted"]);
    }
  });

  it("records nothing for the current title or the current visibility", () => {
    const fresh = after(request());
    expect(recorded(decide(fresh, { type: "rename", title: "Triple KO" }))).toEqual([]);
    // A clip starts private.
    expect(recorded(decide(fresh, { type: "setVisibility", public: false }))).toEqual([]);
    const open = after(request(), { type: "setVisibility", public: true });
    expect(recorded(decide(open, { type: "setVisibility", public: true }))).toEqual([]);
    expect(recorded(decide(open, { type: "setVisibility", public: false }))).toEqual(["ClipVisibilityChanged"]);
  });

  describe("schema violations become a reason, not a crash", () => {
    const check = (state: ClipState, command: ClipCommand) => {
      const decision = decide(state, command);
      if (decision._tag !== "Accepted") throw new Error("expected the rules to accept; the schema is what refuses");
      return toNewEvents(decision.events, { cause: { _tag: "System" } });
    };

    it("refuses a negative start, an empty title and a title over 100 characters", () => {
      expect(check(initial, request(-5, 10))).toMatchObject({ ok: false, reason: expect.stringContaining("ClipRequested") });
      expect(check(initial, request(10, 40, ""))).toMatchObject({ ok: false });
      expect(check(after(request()), { type: "rename", title: "x".repeat(101) })).toMatchObject({ ok: false });
      expect(check(initial, request())).toMatchObject({ ok: true });
    });

    it("refuses more than five cameras", () => {
      const cams = Array.from({ length: 6 }, () => ({ trackId: newId(), x: 0, y: 0, w: 0.2 }));
      expect(check(initial, { ...request(), layout: { cams, audioTrackIds: [] } } as ClipCommand)).toMatchObject({ ok: false });
    });
  });
});
