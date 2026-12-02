import { newId, type AssembledTrack, type Id } from "@smash-clips/core";
import { describe, expect, it } from "vitest";
import { draftToFact, toNewEvents, type Decision } from "../src/domain/decision.ts";
import { decide, evolve, initial, type SessionCommand, type SessionState } from "../src/domain/session.ts";

const sessionId = newId();
const t0 = new Date("2026-11-30T20:00:00.000Z");
const later = (seconds: number) => new Date(t0.getTime() + seconds * 1000);

const start: SessionCommand = { type: "start", sessionId, title: "Game night", startedAt: t0 };
const end: SessionCommand = { type: "end", endedAt: later(3600) };
const track = (trackId: Id, file = `sessions/${sessionId}/original/${trackId}.mp4`): SessionCommand => ({
  type: "recordTrack",
  trackId,
  kind: "camera",
  label: "Ada",
  startedAt: t0,
  endedAt: later(60),
  file,
  mimeType: "video/mp4",
});
const assembled = (trackId: Id): AssembledTrack => ({
  trackId,
  kind: "game",
  label: "Game",
  offset: 0,
  original: `sessions/${sessionId}/original/${trackId}.mp4`,
  hasAudio: true,
});
const assemble = (referenceTrackId: Id, trackIds: ReadonlyArray<Id> = [referenceTrackId], duration = 3600): SessionCommand => ({
  type: "assemble",
  duration,
  referenceTrackId,
  tracks: trackIds.map(assembled),
});
const marker = (at: number): SessionCommand => ({ type: "addMarker", markerId: newId(), at, label: "Clip that!", source: "user" });

/** The state after these commands, each of which must be accepted. */
const after = (...commands: ReadonlyArray<SessionCommand>): SessionState =>
  commands.reduce((state, command) => {
    const decision = decide(state, command);
    if (decision._tag !== "Accepted") throw new Error(`${command.type} was not accepted: ${JSON.stringify(decision)}`);
    return decision.events.map(draftToFact).reduce(evolve, state);
  }, initial);

/** The types of the events a decision records, or the decision itself when it records none. */
const recorded = (decision: Decision) =>
  decision._tag === "Accepted" ? decision.events.map((event) => event.definition.type) : decision;

const rejected = expect.objectContaining({ _tag: "Rejected" });
const notFound = { _tag: "NotFound" };

describe("session: evolve", () => {
  it("follows a session from start to assembled", () => {
    const trackId = newId();
    let state = after(start);
    expect(state).toMatchObject({ status: "recording", title: "Game night", startedAt: "2026-11-30T20:00:00.000Z" });
    state = evolve(state, {
      type: "TrackRecorded",
      payload: { trackId, kind: "mic", label: "Ada", startedAt: "" as never, endedAt: "" as never, file: "a.ogg", mimeType: "audio/ogg" },
    });
    expect(state).toMatchObject({ status: "recording", trackFiles: new Map([[trackId, "a.ogg"]]) });
    state = evolve(state, { type: "SessionEnded", payload: { endedAt: "" as never } });
    expect(state.status).toBe("ended");
    state = evolve(state, { type: "SessionRenamed", payload: { title: "Finals" } });
    expect(state).toMatchObject({ status: "ended", title: "Finals" });
    state = evolve(state, { type: "SessionAssembled", payload: { duration: 90, referenceTrackId: trackId, tracks: [] } });
    expect(state).toMatchObject({ status: "assembled", duration: 90, title: "Finals" });
    expect(evolve(state, { type: "SessionDeleted", payload: {} })).toEqual({ status: "deleted" });
  });

  it("ignores events that decide nothing, and events on a stream that never started", () => {
    const state = after(start);
    expect(evolve(state, { type: "MarkerAdded", payload: { markerId: newId(), at: 1, label: "", source: "seed" } })).toBe(state);
    expect(evolve(state, { type: "ParticipantJoined", payload: { userId: "u", name: "Ada", joinedAt: "" as never } })).toBe(state);
    expect(evolve(initial, { type: "SessionRenamed", payload: { title: "x" } })).toEqual({ status: "absent" });
  });

  it("stays deleted whatever comes after", () => {
    const deleted = after(start, { type: "delete" });
    expect(evolve(deleted, { type: "SessionRenamed", payload: { title: "back" } })).toEqual({ status: "deleted" });
  });
});

describe("session: decide", () => {
  it("starts a new session", () => {
    const decision = decide(initial, { ...start, moduleId: "smash" });
    expect(decision).toMatchObject({
      _tag: "Accepted",
      events: [{ payload: { sessionId, title: "Game night", startedAt: "2026-11-30T20:00:00.000Z", moduleId: "smash" } }],
    });
    expect(recorded(decision)).toEqual(["SessionStarted"]);
  });

  it("leaves moduleId out when there is none", () => {
    const decision = decide(initial, start);
    expect(decision._tag === "Accepted" && "moduleId" in (decision.events[0]!.payload as object)).toBe(false);
  });

  it("rejects starting a session that exists or was deleted", () => {
    expect(decide(after(start), start)).toEqual(rejected);
    expect(decide(after(start, { type: "delete" }), start)).toEqual(rejected);
  });

  it("rejects a start time that is not a date", () => {
    expect(decide(initial, { ...start, startedAt: new Date(Number.NaN) })).toEqual(rejected);
  });

  it("answers NotFound for every other command on an empty stream", () => {
    const commands: SessionCommand[] = [track(newId()), marker(1), end, assemble(newId()), { type: "rename", title: "x" }, { type: "delete" }];
    for (const command of commands) expect(decide(initial, command), command.type).toEqual(notFound);
  });

  it("answers NotFound after a delete, except that deleting again does nothing", () => {
    const deleted = after(start, { type: "delete" });
    const commands: SessionCommand[] = [track(newId()), marker(1), end, assemble(newId()), { type: "rename", title: "x" }];
    for (const command of commands) expect(decide(deleted, command), command.type).toEqual(notFound);
    expect(recorded(decide(deleted, { type: "delete" }))).toEqual([]);
  });

  it("deletes in any living state", () => {
    const id = newId();
    for (const state of [after(start), after(start, end), after(start, end, assemble(id))]) {
      expect(recorded(decide(state, { type: "delete" }))).toEqual(["SessionDeleted"]);
    }
  });

  describe("tracks", () => {
    it("records a track while recording and after the end", () => {
      expect(recorded(decide(after(start), track(newId())))).toEqual(["TrackRecorded"]);
      expect(recorded(decide(after(start, end), track(newId())))).toEqual(["TrackRecorded"]);
    });

    it("rejects a track once the session is assembled", () => {
      const id = newId();
      expect(decide(after(start, end, assemble(id)), track(newId()))).toEqual(rejected);
    });

    it("records nothing for a track already recorded with the same file, and rejects a different file", () => {
      const id = newId();
      const state = after(start, track(id, "a.mp4"));
      expect(recorded(decide(state, track(id, "a.mp4")))).toEqual([]);
      expect(decide(state, track(id, "b.mp4"))).toEqual(rejected);
    });

    it("rejects a track that ends before it starts, or has an invalid time", () => {
      const base = track(newId());
      expect(decide(after(start), { ...base, endedAt: later(-1) } as SessionCommand)).toEqual(rejected);
      expect(decide(after(start), { ...base, endedAt: new Date(Number.NaN) } as SessionCommand)).toEqual(rejected);
    });
  });

  describe("markers", () => {
    it("adds a marker with the given id", () => {
      const command = marker(12.5);
      expect(decide(after(start), command)).toMatchObject({
        _tag: "Accepted",
        events: [{ payload: { markerId: (command as { markerId: Id }).markerId, at: 12.5, label: "Clip that!", source: "user" } }],
      });
    });

    it("accepts any time before the session is assembled", () => {
      expect(recorded(decide(after(start, end), marker(999_999)))).toEqual(["MarkerAdded"]);
    });

    it("rejects a marker past the end of an assembled session, and accepts one at the very end", () => {
      const id = newId();
      const state = after(start, end, assemble(id, [id], 100));
      expect(decide(state, marker(100.01))).toEqual(rejected);
      expect(recorded(decide(state, marker(100)))).toEqual(["MarkerAdded"]);
    });
  });

  describe("end", () => {
    it("ends a recording session", () => {
      expect(decide(after(start), end)).toMatchObject({ _tag: "Accepted", events: [{ payload: { endedAt: "2026-11-30T21:00:00.000Z" } }] });
    });

    it("rejects ending twice, also once assembled", () => {
      const id = newId();
      expect(decide(after(start, end), end)).toEqual(rejected);
      expect(decide(after(start, end, assemble(id)), end)).toEqual(rejected);
    });

    it("rejects an end before the start", () => {
      expect(decide(after(start), { type: "end", endedAt: later(-1) })).toEqual(rejected);
    });
  });

  describe("assemble", () => {
    it("assembles an ended session", () => {
      const [a, b] = [newId(), newId()];
      expect(recorded(decide(after(start, end), assemble(a, [b, a])))).toEqual(["SessionAssembled"]);
    });

    it("rejects assembling before the end", () => {
      expect(decide(after(start), assemble(newId()))).toEqual(rejected);
    });

    it("rejects a reference track that is not among the tracks", () => {
      expect(decide(after(start, end), assemble(newId(), [newId()]))).toEqual(rejected);
      expect(decide(after(start, end), assemble(newId(), []))).toEqual(rejected);
    });

    it("rejects a track listed twice", () => {
      const id = newId();
      expect(decide(after(start, end), assemble(id, [id, id]))).toEqual(rejected);
    });

    it("rejects assembling twice", () => {
      const id = newId();
      expect(decide(after(start, end, assemble(id)), assemble(id))).toEqual(rejected);
    });
  });

  describe("rename", () => {
    it("renames, and records nothing when the title is unchanged", () => {
      expect(recorded(decide(after(start), { type: "rename", title: "Finals" }))).toEqual(["SessionRenamed"]);
      expect(recorded(decide(after(start), { type: "rename", title: "Game night" }))).toEqual([]);
      const renamed = after(start, { type: "rename", title: "Finals" });
      expect(recorded(decide(renamed, { type: "rename", title: "Finals" }))).toEqual([]);
      expect(recorded(decide(renamed, { type: "rename", title: "Game night" }))).toEqual(["SessionRenamed"]);
    });
  });

  describe("schema violations become a reason, not a crash", () => {
    const check = (state: SessionState, command: SessionCommand) => {
      const decision = decide(state, command);
      if (decision._tag !== "Accepted") throw new Error("expected the rules to accept; the schema is what refuses");
      return toNewEvents(decision.events, { cause: { _tag: "System" } });
    };

    it("refuses a title over 100 characters, on start and on rename", () => {
      expect(check(initial, { ...start, title: "x".repeat(101) })).toMatchObject({ ok: false });
      expect(check(after(start), { type: "rename", title: "x".repeat(101) })).toMatchObject({ ok: false });
      expect(check(after(start), { type: "rename", title: "x".repeat(100) })).toMatchObject({ ok: true });
    });

    it("refuses a negative marker time and a negative duration", () => {
      const id = newId();
      expect(check(after(start), marker(-0.5))).toMatchObject({ ok: false, reason: expect.stringContaining("MarkerAdded") });
      expect(check(after(start, end), assemble(id, [id], -1))).toMatchObject({ ok: false });
    });
  });

  describe("reassemble (D46)", () => {
    const reassemble = (referenceTrackId: Id, trackIds: ReadonlyArray<Id> = [referenceTrackId], duration = 3500): SessionCommand => ({
      type: "reassemble",
      requestedByUserId: "u-admin",
      referenceTrackId,
      duration,
      tracks: trackIds.map(assembled),
    });

    it("assembles an assembled session again: its length changes, it stays assembled", () => {
      const id = newId();
      const ready = after(start, end, assemble(id));
      expect(recorded(decide(ready, reassemble(id)))).toEqual(["SessionReassembled"]);
      expect(after(start, end, assemble(id), reassemble(id, [id], 3500))).toMatchObject({ status: "assembled", duration: 3500 });
      // And again.
      expect(recorded(decide(after(start, end, assemble(id), reassemble(id)), reassemble(id)))).toEqual(["SessionReassembled"]);
      // Markers can still be added within its new length.
      expect(recorded(decide(after(start, end, assemble(id), reassemble(id, [id], 100)), marker(100)))).toEqual(["MarkerAdded"]);
    });

    it("refuses a session that is not assembled, a list without its reference track, a track twice, and no tracks", () => {
      const id = newId();
      expect(decide(after(start), reassemble(id))).toEqual(rejected);
      expect(decide(after(start, end), reassemble(id))).toEqual(rejected);
      const ready = after(start, end, assemble(id));
      expect(decide(ready, reassemble(id, [newId()]))).toEqual(rejected);
      expect(decide(ready, reassemble(id, [id, id]))).toEqual(rejected);
      expect(decide(ready, { type: "reassemble", requestedByUserId: "u-admin", referenceTrackId: id, duration: 1, tracks: [] })).toEqual(rejected);
      expect(decide(initial, reassemble(id))).toEqual(notFound);
      expect(decide(after(start, end, assemble(id), { type: "delete" }), reassemble(id))).toEqual(notFound);
    });
  });
});
