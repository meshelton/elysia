import { newId, type Id } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import { rawPrefix, sweepAction, sweepOnce } from "../src/livekit/sweep.ts";
import { SessionCommands } from "../src/services/Commands.ts";
import { LiveKit, LiveKitUnavailable } from "../src/services/LiveKit.ts";
import { MediaStore } from "../src/services/MediaStore.ts";
import { ReadModels } from "../src/services/ReadModels.ts";
import { SessionAssembly } from "../src/services/SessionAssembly.ts";

describe("what to do with an ended session nobody finished", () => {
  const base = { activeRecordings: 0, recordedTracks: 0, rawFiles: 0, emptySweeps: 0 };
  it("waits while anything is still recording", () => {
    expect(sweepAction({ ...base, activeRecordings: 1, recordedTracks: 3 })).toBe("wait");
  });
  it("assembles once there are recordings and nothing is recording", () => {
    expect(sweepAction({ ...base, recordedTracks: 2 })).toBe("assemble");
  });
  it("deletes an empty night only on the second look", () => {
    expect(sweepAction(base)).toBe("wait");
    expect(sweepAction({ ...base, emptySweeps: 1 })).toBe("delete");
  });
  it("never deletes a session whose recordings are in the bucket but were not reported", () => {
    expect(sweepAction({ ...base, rawFiles: 4, emptySweeps: 5 })).toBe("needs-attention");
  });
});

interface Fake {
  readonly id: Id;
  tracks: number;
  active: number | "off";
  raw: number;
}

const world = (sessions: Array<Fake>) => {
  const log: Array<string> = [];
  const unused = Effect.die("unused") as never;
  const layer = Layer.mergeAll(
    Layer.succeed(ReadModels, {
      caughtUp: Effect.void,
      listSessionsWithStatus: () => Effect.succeed(sessions.map((s) => ({ id: s.id }))),
      getSession: (id: Id) =>
        Effect.sync(() => {
          const found = sessions.find((s) => s.id === id);
          return found && { id, status: "assembling", recordedTracks: Array.from({ length: found.tracks }) };
        }),
    } as never),
    Layer.succeed(LiveKit, {
      activeRecordings: (room: string) => {
        const active = sessions.find((s) => s.id === room)!.active;
        return active === "off" ? Effect.fail(new LiveKitUnavailable({ message: "off" })) : Effect.succeed(active);
      },
    } as never),
    Layer.succeed(MediaStore, {
      list: (prefix: string) =>
        Effect.succeed(Array.from({ length: sessions.find((s) => rawPrefix(s.id) === prefix)?.raw ?? 0 })),
    } as never),
    Layer.succeed(SessionCommands, {
      delete: (id: Id, context: { idempotencyKey?: string }) =>
        Effect.sync(() => {
          log.push(`delete ${id} ${context.idempotencyKey}`);
          sessions.splice(sessions.findIndex((s) => s.id === id), 1);
        }),
    } as never),
    Layer.succeed(SessionAssembly, {
      start: (id: string) => Effect.sync(() => void log.push(`assemble ${id}`)),
      resumeUnfinished: unused,
    }),
  );
  const seen = new Map<string, number>();
  return { log, sweep: () => Effect.runPromise(sweepOnce(seen).pipe(Effect.provide(layer))) };
};

describe("the sweep", () => {
  it("assembles a session whose last webhook was missed, also with the media server gone", async () => {
    const a: Fake = { id: newId(), tracks: 2, active: 0, raw: 0 };
    const b: Fake = { id: newId(), tracks: 1, active: "off", raw: 0 };
    const stillRecording: Fake = { id: newId(), tracks: 1, active: 1, raw: 0 };
    const w = world([a, b, stillRecording]);
    await w.sweep();
    expect(w.log).toEqual([`assemble ${a.id}`, `assemble ${b.id}`]);
  });

  it("deletes an empty night on the second sweep, and not one that got a recording in between", async () => {
    const empty: Fake = { id: newId(), tracks: 0, active: 0, raw: 0 };
    const late: Fake = { id: newId(), tracks: 0, active: 0, raw: 0 };
    const w = world([empty, late]);
    await w.sweep();
    expect(w.log).toEqual([]);
    late.tracks = 1;
    await w.sweep();
    expect(w.log).toEqual([`delete ${empty.id} sweep:delete:${empty.id}`, `assemble ${late.id}`]);
  });

  it("leaves alone, however often it looks, a session with unreported files in the bucket", async () => {
    const orphaned: Fake = { id: newId(), tracks: 0, active: 0, raw: 3 };
    const w = world([orphaned]);
    for (let i = 0; i < 4; i++) await w.sweep();
    expect(w.log).toEqual([]);
  });
});

describe("a feed's owner name", () => {
  // Seen on a real LiveKit server: `track_published` carries the identity and an empty name.
  it("is filled in when the webhook came without one, and never overwritten", async () => {
    const { withOwnerName } = await import("../src/livekit/sessionWebhooks.ts");
    const event = { id: "e", kind: "track_published", room: "r", createdAtMs: 0, participant: { identity: "u1", name: "" } } as never;
    expect(withOwnerName(event, "Shelly").participant).toEqual({ identity: "u1", name: "Shelly" });
    expect(withOwnerName(event, undefined).participant).toEqual({ identity: "u1", name: "" });
    const named = { ...(event as object), participant: { identity: "u1", name: "From LiveKit" } } as never;
    expect(withOwnerName(named, "Shelly").participant).toEqual({ identity: "u1", name: "From LiveKit" });
  });
});
