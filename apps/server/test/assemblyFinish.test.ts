/**
 * Finishing a night that has ended: waiting for its last recording, then
 * assembling it, deleting it if it recorded nothing, or leaving it for a
 * person. The decision is `afterLook`; the waiting is the assembly workflow
 * on the real engine (a test Postgres), with the outside world as fakes a
 * test can change while the workflow waits.
 *
 * This is what the once-a-minute sweep of D27 did, and its cases are here.
 */
import { newId, type Id } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it, vi } from "vitest";
import { afterLook, defaultWaitTimes, notWaitedYet, rawPrefix, type Look, type Waited } from "../src/assembly/finish.ts";
import { makeSessionAssemblyInProcess, SessionAssemblyWorkflow, type AssemblyOutcome } from "../src/assembly/SessionAssemblyWorkflow.ts";
import { SessionCommands } from "../src/services/Commands.ts";
import { LiveKit, LiveKitUnavailable } from "../src/services/LiveKit.ts";
import { MediaStore } from "../src/services/MediaStore.ts";
import { ReadModels } from "../src/services/ReadModels.ts";
import { SessionAssembly } from "../src/services/SessionAssembly.ts";
import { freshDatabase } from "../src/testing/postgres.ts";
import { testWorkflowEngine } from "../src/testing/workflows.ts";
import { workflows } from "../src/workflows/installed.ts";
import { WorkflowRuns, workflowRuns } from "../src/workflows/runs.ts";

vi.setConfig({ testTimeout: 30_000 });

describe("what to do after a look at an ended session", () => {
  const assembling: Look = { status: "assembling", activeRecordings: 0, recordedTracks: 0, rawFiles: 0 };
  const waited = (counts: Partial<Waited>): Waited => ({ ...notWaitedYet, ...counts });

  it("waits while anything is still recording", () => {
    expect(afterLook({ ...assembling, activeRecordings: 1, recordedTracks: 3 }, notWaitedYet)).toEqual({
      _tag: "Wait",
      seconds: defaultWaitTimes.recordingSeconds,
      waited: waited({ looks: 1 }),
    });
  });

  it("looks once more, a little later, before assembling: a recording that just finished may not be reported yet", () => {
    const first = afterLook({ ...assembling, recordedTracks: 2 }, notWaitedYet);
    expect(first).toEqual({ _tag: "Wait", seconds: defaultWaitTimes.settleSeconds, waited: waited({ looks: 1, quiet: 1 }) });
    expect(afterLook({ ...assembling, recordedTracks: 3 }, waited({ looks: 1, quiet: 1 }))).toEqual({ _tag: "Assemble" });
    // A recording that starts up again in between starts the count again.
    const again = afterLook({ ...assembling, activeRecordings: 1, recordedTracks: 2 }, waited({ looks: 1, quiet: 1 }));
    expect(again).toMatchObject({ _tag: "Wait", waited: { quiet: 0 } });
  });

  it("assembles at the first quiet look when there is no settling time", () => {
    expect(afterLook({ ...assembling, recordedTracks: 2 }, notWaitedYet, { ...defaultWaitTimes, settleSeconds: 0 })).toEqual({
      _tag: "Assemble",
    });
  });

  it("deletes an empty night only on the second look in a row that finds it empty", () => {
    const first = afterLook(assembling, notWaitedYet);
    expect(first).toEqual({ _tag: "Wait", seconds: defaultWaitTimes.emptySeconds, waited: waited({ looks: 1, empty: 1 }) });
    expect(afterLook(assembling, waited({ looks: 1, empty: 1 }))).toEqual({ _tag: "Delete" });
    // Empty, then recording, then empty again is one empty look, not two.
    expect(afterLook(assembling, waited({ looks: 2, empty: 0 }))).toMatchObject({ _tag: "Wait" });
  });

  it("never deletes a session whose recordings are in the bucket but were not reported", () => {
    expect(afterLook({ ...assembling, rawFiles: 4 }, waited({ looks: 5, empty: 1 }))).toEqual({
      _tag: "NeedsAttention",
      reason: "the bucket holds 4 recordings of this session that were never reported",
    });
  });

  it("leaves alone a session that is still open or already assembled", () => {
    expect(afterLook({ ...assembling, status: "recording" }, notWaitedYet)).toEqual({ _tag: "Skip" });
    expect(afterLook({ ...assembling, status: "ready" }, notWaitedYet)).toEqual({ _tag: "Skip" });
  });

  it("looks a few times for a session the read side does not have before deciding it is gone", () => {
    const gone: Look = { ...assembling, status: "gone" };
    expect(afterLook(gone, notWaitedYet)).toEqual({ _tag: "Wait", seconds: defaultWaitTimes.goneSeconds, waited: waited({ looks: 1, gone: 1 }) });
    expect(afterLook(gone, waited({ looks: 2, gone: 2 }))).toEqual({ _tag: "Skip" });
  });

  it("gives up, for a person to look at, on a room that never stops recording", () => {
    const stuck = afterLook({ ...assembling, activeRecordings: 1 }, waited({ looks: defaultWaitTimes.maxLooks - 1 }));
    expect(stuck).toMatchObject({ _tag: "NeedsAttention" });
  });
});

// ---------------------------------------------------------------------------
// The workflow's waiting, against a world a test can change
// ---------------------------------------------------------------------------

interface Night {
  readonly id: Id;
  /** `TrackRecorded` events so far. */
  tracks: number;
  /** Recordings still running, or "off" for a media server that is gone. */
  active: number | "off";
  /** Files in the bucket under the room's raw prefix. */
  raw: number;
  status: "recording" | "assembling" | "ready";
  deleted?: boolean;
}

/** A server over a set of nights. Media work is a stand-in: every recording is a 10-second camera. */
const withNights = async <A>(nights: Array<Night>, body: (world: {
  readonly log: Array<string>;
  readonly start: (id: Id) => Promise<void>;
  readonly finished: () => Promise<{ sessionId: Id; outcome: AssemblyOutcome }>;
  readonly run: (id: Id) => Promise<{ status: string; detail?: string } | undefined>;
  readonly looks: (id: Id) => number;
}) => Promise<A>) => {
  const log: Array<string> = [];
  const looked = new Map<string, number>();
  const done: Array<{ sessionId: Id; outcome: AssemblyOutcome }> = [];
  const waiting: Array<(value: { sessionId: Id; outcome: AssemblyOutcome }) => void> = [];
  const find = (id: string) => nights.find((night) => night.id === id && !night.deleted);
  const layer = makeSessionAssemblyInProcess({
    // Quick, but long enough for a test to change the world between two looks.
    waitTimes: { settleSeconds: 0.05, recordingSeconds: 0.05, emptySeconds: 0.2, goneSeconds: 0.01, goneLooks: 2 },
    tools: {
      probe: () => Effect.succeed({ duration: 10, video: { codec: "h264", width: 640, height: 480, fps: 30 }, audio: [] }),
      gamePreview: () => Effect.void,
      cameraPreview: () => Effect.void,
    },
    onFinished: (sessionId, outcome) => {
      const next = waiting.shift();
      if (next) next({ sessionId, outcome });
      else done.push({ sessionId, outcome });
    },
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ReadModels, {
          caughtUp: Effect.void,
          getSession: (id: Id) =>
            Effect.sync(() => {
              const night = find(id);
              looked.set(id, (looked.get(id) ?? 0) + 1);
              return (
                night && {
                  id,
                  status: night.status,
                  startedAt: "2026-11-27T20:00:00.000Z",
                  recordedTracks: Array.from({ length: night.tracks }, (_, index) => ({
                    trackId: `00000000-0000-4000-8000-00000000000${index}`,
                    kind: "camera",
                    label: `Camera ${index}`,
                    startedAt: "2026-11-27T20:00:00.000Z",
                    endedAt: "2026-11-27T20:00:10.000Z",
                    file: `raw/${id}/${index}.mp4`,
                    mimeType: "video/mp4",
                  })),
                }
              );
            }),
        } as never),
        Layer.succeed(LiveKit, {
          activeRecordings: (room: string) => {
            const active = find(room)?.active ?? 0;
            return active === "off" ? Effect.fail(new LiveKitUnavailable({ message: "off" })) : Effect.succeed(active);
          },
        } as never),
        Layer.succeed(MediaStore, {
          list: (prefix: string) =>
            Effect.succeed(Array.from({ length: nights.find((night) => rawPrefix(night.id) === prefix)?.raw ?? 0 })),
          urlFor: (key: string) => Effect.succeed(`/bucket/${key}`),
          putFile: (key: string) => Effect.succeed({ key, sizeBytes: 1 }),
        } as never),
        Layer.succeed(SessionCommands, {
          delete: (id: Id, context: { idempotencyKey?: string }) =>
            Effect.sync(() => {
              log.push(`delete ${id} ${context.idempotencyKey}`);
              find(id)!.deleted = true;
            }),
          assemble: (id: Id, input: { tracks: ReadonlyArray<unknown> }) =>
            Effect.sync(() => {
              log.push(`assemble ${id} with ${input.tracks.length}`);
              find(id)!.status = "ready";
            }),
        } as never),
      ),
    ),
    Layer.provideMerge(workflowRuns(workflows)),
    Layer.provideMerge(testWorkflowEngine(freshDatabase().url)),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const assembly = yield* SessionAssembly;
      const runs = yield* WorkflowRuns;
      return yield* Effect.promise(() =>
        body({
          log,
          start: (id) => Effect.runPromise(assembly.start(id)),
          finished: () => {
            const ready = done.shift();
            return ready ? Promise.resolve(ready) : new Promise((resolve) => waiting.push(resolve));
          },
          run: async (id) =>
            Effect.runPromise(runs.get("SessionAssembly", await Effect.runPromise(SessionAssemblyWorkflow.executionId({ sessionId: id })))),
          looks: (id) => looked.get(id) ?? 0,
        }),
      );
    }).pipe(Effect.provide(layer)),
  );
};

const night = (overrides: Partial<Night> = {}): Night => ({ id: newId(), tracks: 0, active: 0, raw: 0, status: "assembling", ...overrides });

describe("the assembly workflow waits for a night's last recording", () => {
  it("assembles a night whose recordings are all in, also with the media server gone", async () => {
    const a = night({ tracks: 2 });
    const b = night({ tracks: 1, active: "off" });
    await withNights([a, b], async (world) => {
      await world.start(a.id);
      expect(await world.finished()).toEqual({ sessionId: a.id, outcome: "assembled" });
      await world.start(b.id);
      expect(await world.finished()).toEqual({ sessionId: b.id, outcome: "assembled" });
      expect(world.log).toEqual([`assemble ${a.id} with 2`, `assemble ${b.id} with 1`]);
    });
  });

  it("waits while the room is still recording, and assembles with the recording that came in meanwhile", async () => {
    const late = night({ tracks: 1, active: 1 });
    await withNights([late], async (world) => {
      await world.start(late.id);
      // It keeps looking and does nothing else.
      await vi.waitFor(() => expect(world.looks(late.id)).toBeGreaterThanOrEqual(3));
      expect(world.log).toEqual([]);
      expect(await world.run(late.id)).toMatchObject({ status: expect.stringMatching(/running|waiting/) });
      // The last recording finishes and is reported.
      late.tracks = 2;
      late.active = 0;
      expect(await world.finished()).toEqual({ sessionId: late.id, outcome: "assembled" });
      expect(world.log).toEqual([`assemble ${late.id} with 2`]);
    });
  });

  it("deletes an empty night on its second empty look, and not one that got a recording in between", async () => {
    const empty = night();
    const late = night();
    await withNights([empty, late], async (world) => {
      await world.start(empty.id);
      await world.start(late.id);
      // Both have been looked at once and found empty; neither is deleted yet.
      await vi.waitFor(() => expect(world.looks(empty.id) >= 1 && world.looks(late.id) >= 1).toBe(true));
      expect(world.log).toEqual([]);
      late.tracks = 1;
      const outcomes = [await world.finished(), await world.finished()].sort((x, y) => x.outcome.localeCompare(y.outcome));
      expect(outcomes).toEqual([
        { sessionId: late.id, outcome: "assembled" },
        { sessionId: empty.id, outcome: "deleted" },
      ]);
      expect([...world.log].sort()).toEqual(
        [`assemble ${late.id} with 1`, `delete ${empty.id} session-assembly:delete:${empty.id}`].sort(),
      );
    });
  });

  it("parks, with the reason, a night whose recordings are in the bucket but were never reported", async () => {
    const orphaned = night({ raw: 3 });
    await withNights([orphaned], async (world) => {
      await world.start(orphaned.id);
      expect(await world.finished()).toEqual({ sessionId: orphaned.id, outcome: "failed" });
      await vi.waitFor(async () =>
        expect(await world.run(orphaned.id)).toMatchObject({
          status: "failed",
          detail: expect.stringContaining("the bucket holds 3 recordings of this session that were never reported"),
        }),
      );
      // Nothing was deleted and nothing assembled, and it does not keep trying.
      const looks = world.looks(orphaned.id);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(world.looks(orphaned.id)).toBe(looks);
      expect(world.log).toEqual([]);
    });
  });

  it("does nothing for a session that was deleted before its turn came", async () => {
    const gone = newId();
    await withNights([], async (world) => {
      await world.start(gone);
      expect(await world.finished()).toEqual({ sessionId: gone, outcome: "skipped" });
      expect(world.log).toEqual([]);
    });
  });
});
