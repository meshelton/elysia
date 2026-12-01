/**
 * A safety net for nights that ended but were never finished off.
 *
 * Normally the last webhook of a night starts assembly. That can be missed:
 * the server restarted while it waited, LiveKit's last webhook was lost, the
 * media server was destroyed first, or assembly failed. Without this such a
 * session would sit at "assembling" until the next restart, or for ever.
 *
 * Every so often, each session that has ended and is not assembled is looked
 * at again.
 */
import type { Id } from "@smash-clips/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SessionCommands } from "../services/Commands.ts";
import { LiveKit } from "../services/LiveKit.ts";
import { MediaStore } from "../services/MediaStore.ts";
import { ReadModels } from "../services/ReadModels.ts";
import { SessionAssembly } from "../services/SessionAssembly.ts";

export type SweepAction = "wait" | "assemble" | "delete" | "needs-attention";

/**
 * What to do with one ended, unassembled session.
 *
 * `emptySweeps` is how many sweeps in a row have already found it with no
 * recorded tracks and nothing recording. An empty night is only deleted on
 * the second such look, so a recording whose webhook is a moment late is not
 * thrown away with it.
 */
export const sweepAction = (facts: {
  readonly activeRecordings: number;
  readonly recordedTracks: number;
  readonly rawFiles: number;
  readonly emptySweeps: number;
}): SweepAction => {
  if (facts.activeRecordings > 0) return "wait";
  if (facts.recordedTracks > 0) return "assemble";
  // Files exist that the log never heard about: the webhooks for them were
  // lost. Deleting the session would orphan real recordings, so leave it.
  if (facts.rawFiles > 0) return "needs-attention";
  return facts.emptySweeps >= 1 ? "delete" : "wait";
};

/** Where LiveKit writes a room's recordings (the room's name is the session's id). */
export const rawPrefix = (sessionId: string): string => `raw/${sessionId}/`;

/** Looks once at every ended, unassembled session. `emptySeen` carries the empty ones from sweep to sweep. */
export const sweepOnce = (emptySeen: Map<string, number>) =>
  Effect.gen(function* () {
    const readModels = yield* ReadModels;
    const livekit = yield* LiveKit;
    const media = yield* MediaStore;
    const sessions = yield* SessionCommands;
    const assembly = yield* SessionAssembly;

    yield* readModels.caughtUp;
    const waiting = yield* readModels.listSessionsWithStatus("assembling");
    const ids = new Set<string>(waiting.map((session) => session.id));
    for (const id of emptySeen.keys()) if (!ids.has(id)) emptySeen.delete(id);

    for (const { id } of waiting) {
      const session = yield* readModels.getSession(id);
      if (session === undefined || session.status !== "assembling") continue;
      // With the media server gone, nothing is recording there any more.
      const activeRecordings = yield* livekit
        .activeRecordings(id)
        .pipe(Effect.catchTag("LiveKitUnavailable", () => Effect.succeed(0)));
      const recordedTracks = session.recordedTracks.length;
      const rawFiles = recordedTracks > 0 || activeRecordings > 0 ? 0 : (yield* media.list(rawPrefix(id))).length;
      const action = sweepAction({ activeRecordings, recordedTracks, rawFiles, emptySweeps: emptySeen.get(id) ?? 0 });
      switch (action) {
        case "assemble":
          emptySeen.delete(id);
          // Starting a session that is already being assembled does nothing.
          yield* assembly.start(id);
          break;
        case "delete":
          emptySeen.delete(id);
          yield* Effect.logInfo("deleting a night that recorded nothing").pipe(Effect.annotateLogs({ sessionId: id }));
          yield* sessions.delete(id as Id, { cause: { _tag: "System" }, idempotencyKey: `sweep:delete:${id}` });
          break;
        case "needs-attention":
          yield* Effect.logError(
            "a session has recordings in the bucket that were never reported; it is left as it is",
          ).pipe(Effect.annotateLogs({ sessionId: id, prefix: rawPrefix(id), files: rawFiles }));
          break;
        case "wait":
          if (activeRecordings === 0) emptySeen.set(id, (emptySeen.get(id) ?? 0) + 1);
          break;
      }
    }
  });

/** Runs the sweep for as long as the server is up. One failed sweep is logged and the next still runs. */
export const SessionSweepLive = (every: Duration.Input = "1 minute") =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const emptySeen = new Map<string, number>();
      const once = sweepOnce(emptySeen).pipe(
        Effect.catchCause((cause) => Effect.logError("the sweep of unfinished sessions failed", cause)),
      );
      yield* Effect.forkScoped(Effect.forever(Effect.sleep(every).pipe(Effect.andThen(once))));
    }),
  );
