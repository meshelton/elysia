/**
 * Assembly finishes a night that has ended. It waits until nothing in the
 * room is still being recorded, then turns the raw recordings into something
 * to watch: it measures each recorded track, places it on the session's
 * timeline, makes the browser previews, and records `SessionAssembled`. A
 * night that recorded nothing is deleted instead.
 *
 * It reads from and writes to the bucket only, so it does not need the media
 * server. It is a durable workflow keyed by the session's id
 * (`assembly/SessionAssemblyWorkflow.ts`): it survives a restart with
 * nothing here to call, and doing a step twice is harmless.
 */
import type { Id } from "@smash-clips/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface SessionAssemblyShape {
  /**
   * Start finishing an ended session and return at once. Starting one that
   * is already being finished, or is already assembled, does nothing.
   */
  readonly start: (sessionId: Id) => Effect.Effect<void>;
  /**
   * Start assembling an assembled session again, for an admin
   * (`SessionReassembled`): a new run each time, which the workflows list
   * shows. Returns at once with the run's name and id.
   */
  readonly reassemble: (
    sessionId: Id,
    requestedByUserId: string,
  ) => Effect.Effect<{ readonly workflow: string; readonly executionId: string }, unknown>;
}

export class SessionAssembly extends Context.Service<SessionAssembly, SessionAssemblyShape>()(
  "SmashClips.SessionAssembly",
) {}
