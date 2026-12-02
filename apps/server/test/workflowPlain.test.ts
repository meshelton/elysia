/**
 * The plain decisions around the workflows: how a stored run reads as a
 * status, what a run's key is, and which clips an ended match gets. No
 * engine and no database here.
 */
import { Id, newId, type AssembledTrack } from "@smash-clips/core";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { clipIdFor, cutRange, highlightClips, LIVE_LOOK_SECONDS, liveWaitSeconds, matchClip } from "../src/matches/watchable.ts";
import { statusOf, summaryOf } from "../src/workflows/runs.ts";
import { runKey } from "../src/workflows/steps.ts";

describe("how the engine's stored answer to a run reads", () => {
  it("is running while there is no answer: a step is at work, or the server is down", () => {
    expect(statusOf(undefined)).toEqual({ status: "running" });
  });

  it("is waiting when the run suspended itself for a timer or another run", () => {
    expect(statusOf({ _tag: "Success", value: { _tag: "Suspended" } })).toEqual({ status: "waiting" });
  });

  it("is failed, with the step and its reason, when a step failed", () => {
    const reply = {
      _tag: "Success",
      value: {
        _tag: "Suspended",
        failed: true,
        cause: [{ _tag: "Die", defect: { _tag: "StepFailed", step: "preview/abc", message: "MediaStoreError: bucket is down" } }],
      },
    };
    expect(statusOf(reply)).toEqual({ status: "failed", detail: "preview/abc: MediaStoreError: bucket is down" });
    // A reason that is only a string, as a workflow that fails outside a step leaves.
    expect(statusOf({ value: { _tag: "Suspended", failed: true, cause: [{ _tag: "Die", defect: "boom" }] } })).toEqual({
      status: "failed",
      detail: "boom",
    });
  });

  it("is done, with how it ended, when the run finished", () => {
    expect(statusOf({ value: { _tag: "Complete", exit: { _tag: "Success", value: "rendered" } } })).toEqual({ status: "done", detail: "rendered" });
    expect(statusOf({ value: { _tag: "Complete", exit: { _tag: "Success", value: null } } })).toEqual({ status: "done" });
  });

  it("is abandoned when the run ended with nothing but an interrupt, and failed when it ended with an error", () => {
    expect(statusOf({ value: { _tag: "Complete", exit: { _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: 59 }] } } })).toEqual({
      status: "abandoned",
    });
    expect(
      statusOf({ value: { _tag: "Complete", exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { step: "x", message: "no" } }] } } }),
    ).toEqual({ status: "failed", detail: "x: no" });
  });

  it("reads a row of the engine's tables as a run", () => {
    // Ids are the engine's own: their upper bits are milliseconds since the start of 2025.
    const at = (iso: string) => String(BigInt(Date.parse(iso) - Date.UTC(2025, 0, 1)) << 22n);
    expect(
      summaryOf({
        entity_type: "Workflow/ClipRender",
        entity_id: "abc123",
        payload: '{"clipId":"c"}',
        id: at("2026-12-02T10:00:00.000Z"),
        reply: null,
        last_step: '{"name":"render-here","attempt":1}',
        last_id: at("2026-12-02T10:00:05.000Z"),
      }),
    ).toEqual({
      workflow: "ClipRender",
      executionId: "abc123",
      subject: '{"clipId":"c"}',
      status: "running",
      lastStep: "render-here",
      startedAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-02T10:00:05.000Z",
    });
  });
});

describe("a run's key", () => {
  it("is the id of the thing it is about, and for a restart that id and which try it is", () => {
    expect(runKey("clip-1", undefined)).toBe("clip-1");
    expect(runKey("clip-1", 0)).toBe("clip-1");
    expect(runKey("clip-1", 2)).toBe("clip-1#2");
  });
});

describe("the clips an ended match gets", () => {
  const track = (kind: AssembledTrack["kind"], extra: Partial<AssembledTrack> = {}): AssembledTrack => ({
    trackId: newId(),
    kind,
    label: kind,
    offset: 0,
    original: `raw/s/${kind}.mp4`,
    width: 640,
    height: 480,
    fps: 30,
    hasAudio: true,
    ...extra,
  });
  const game = track("game");
  const ann = track("camera", { hasAudio: false });
  const bo = track("camera", { hasAudio: false });
  const session = { duration: 600, tracks: [game, ann, bo] };
  const matchId = newId();

  it("have ids made from the match's id, the same every time and different for each part", () => {
    expect(Schema.is(Id)(clipIdFor(matchId, "match"))).toBe(true);
    expect(clipIdFor(matchId, "match")).toBe(clipIdFor(matchId, "match"));
    expect(clipIdFor(matchId, "match")).not.toBe(clipIdFor(matchId, "highlight/1000"));
    expect(clipIdFor(matchId, "match")).not.toBe(clipIdFor(newId(), "match"));
  });

  it("include the whole match: the game with the cameras and every sound", () => {
    const clip = matchClip(matchId, { from: 65, to: 245 }, session)!;
    expect(clip).toMatchObject({ clipId: clipIdFor(matchId, "match"), title: "Match at 1:05", start: 65, end: 245 });
    expect(clip.layout.gameTrackId).toBe(game.trackId);
    expect(clip.layout.cams.map((cam) => cam.trackId)).toEqual([ann.trackId, bo.trackId]);
    expect(clip.layout.audioTrackIds).toEqual([game.trackId]);
  });

  it("cut a match off at the session's end and at the longest clip there may be", () => {
    expect(matchClip(matchId, { from: 590, to: 700 }, session)).toMatchObject({ start: 590, end: 600 });
    expect(matchClip(matchId, { from: 10, to: 5000 }, { ...session, duration: 9000 })).toMatchObject({ start: 10, end: 610 });
  });

  it("are none when there is nothing to show or no time to show it in", () => {
    expect(matchClip(matchId, { from: 10, to: 20 }, { duration: 600, tracks: [] })).toBeUndefined();
    expect(matchClip(matchId, { from: 10, to: 10.5 }, session)).toBeUndefined();
  });

  it("include its highlights and no other match's, earliest first, up to the limit", () => {
    const highlights = [
      { at: 300, label: "KO: Ann on Bo", trackIds: [ann.trackId] },
      { at: 100, label: "KO: Bo on Ann", trackIds: [] },
      { at: 110, label: "KO: Ann on Bo", trackIds: [] },
      { at: 120, label: "KO: Bo on Ann", trackIds: [] },
    ];
    const clips = highlightClips(matchId, { from: 90, to: 200 }, session, highlights, 2);
    expect(clips.map((clip) => [clip.title, clip.start, clip.end])).toEqual([
      ["KO: Bo on Ann (1:40)", 92, 103],
      ["KO: Ann on Bo (1:50)", 102, 113],
    ]);
    expect(clips.map((clip) => clip.clipId)).toEqual([clipIdFor(matchId, "highlight/100000"), clipIdFor(matchId, "highlight/110000")]);
    // The id does not depend on how many highlights came before: a detector run that finds one more changes nobody else's.
    const more = highlightClips(matchId, { from: 90, to: 200 }, session, [{ at: 95, label: "KO", trackIds: [] }, ...highlights], 5);
    expect(more.map((clip) => clip.clipId)).toContain(clipIdFor(matchId, "highlight/100000"));
    expect(highlightClips(matchId, { from: 90, to: 200 }, session, highlights, 0)).toEqual([]);
  });
});

describe("a match cut while its night goes on", () => {
  it("is looked for again within seconds at first, then less often, never less often than the usual wait", () => {
    const waits = Array.from({ length: 10 }, (_, look) => liveWaitSeconds(look, 120));
    expect(waits).toEqual([2, 3, 5, 10, 20, 40, 80, 120, 120, 120]);
    // The first few looks together are well under a minute: the cut appears seconds after the match ended.
    expect(waits.slice(0, 3).reduce((a, b) => a + b)).toBe(10);
    expect(LIVE_LOOK_SECONDS.every((seconds, n) => n === 0 || seconds > LIVE_LOOK_SECONDS[n - 1]!)).toBe(true);
    // A shorter usual wait (tests, impatient settings) caps them all.
    expect(liveWaitSeconds(0, 0.05)).toBe(0.05);
    expect(liveWaitSeconds(-1, 120)).toBe(2);
  });

  it("holds the match's own stretch of the timeline, and an unended match has none", () => {
    expect(cutRange({ startedAt: 2.5, endedAt: 5.5 })).toEqual({ from: 2.5, to: 5.5 });
    expect(cutRange({ startedAt: 2.5 })).toBeUndefined();
    expect(cutRange({ startedAt: 5, endedAt: 5 })).toBeUndefined();
  });
});
