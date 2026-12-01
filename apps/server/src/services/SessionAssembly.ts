/**
 * Assembly turns an ended session's raw recordings into something to watch:
 * it measures each recorded track, places it on the session's timeline,
 * makes the browser previews, and records `SessionAssembled`.
 *
 * It reads from and writes to the bucket only, so it does not need the media
 * server. It must survive a restart: a session left "assembling" is picked
 * up again by `resumeUnfinished`, and doing a step twice is harmless.
 */
import type { Id } from "@smash-clips/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface SessionAssemblyShape {
  /**
   * Start assembling an ended session and return at once. Starting one that
   * is already being assembled, or is already assembled, does nothing.
   */
  readonly start: (sessionId: Id) => Effect.Effect<void>;
  /** Start assembly for every session that ended but was never assembled. Run at start-up. */
  readonly resumeUnfinished: Effect.Effect<void>;
}

export class SessionAssembly extends Context.Service<SessionAssembly, SessionAssemblyShape>()(
  "SmashClips.SessionAssembly",
) {}
