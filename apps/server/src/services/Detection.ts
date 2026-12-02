/**
 * The write side for detectors: observations in, events out, by the game
 * module's rules. Also where a person's "fix this match" is recorded, since
 * it lands on the same streams.
 *
 * **This is the entry point the detector workflow calls.** It is a service,
 * not an HTTP route: the detector runs inside the same cluster (the live
 * singleton and the offline workflow on the vision runners), so it calls
 * this directly and nothing has to be opened to the outside. Until the
 * detector exists, the seed (`seed/smashNight.ts`) and the tests are the
 * callers.
 *
 * A detector calls `observe` with whatever it has, as often as it likes:
 *
 *   yield* detection.observe({
 *     sessionId, feedId: track.trackId, runId: "live", moduleId: "smash",
 *     offsetSeconds: track.offset,           // observations are on the feed's own timeline
 *     observations: [{ kind: "go", at: 132.4, data: {} }, …],
 *   });
 *
 * and an offline run calls `supersede` once it has sent everything, which
 * makes it the run that counts.
 */
import type { Id, Observation } from "@smash-clips/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { NotFound, Rejected } from "./Commands.ts";
import type { EventStoreError } from "./EventStore.ts";

export interface ObserveInput {
  readonly sessionId: Id;
  /** The game feed the detector is watching: the feed's id live, the track's id on a recording. */
  readonly feedId: Id;
  /** `live`, or one id per offline run. */
  readonly runId: string;
  /** The module whose detector this is. A session that has no module yet becomes this module's. */
  readonly moduleId: string;
  /** Added to every observation's `at`: where the feed's own time zero sits on the session's timeline. Default 0. */
  readonly offsetSeconds?: number;
  readonly observations: ReadonlyArray<Observation>;
}

export interface ObserveResult {
  /** Observations that led to at least one event. */
  readonly applied: number;
  /** Observations that changed nothing: repeats, things the rules do not act on, moments before the session began. */
  readonly ignored: number;
  /** Events recorded. */
  readonly events: number;
  /** The matches those events are on. */
  readonly matchIds: ReadonlyArray<Id>;
}

export type DetectionError = NotFound | Rejected | EventStoreError;

export interface DetectionShape {
  /**
   * Apply a batch of observations from one run on one feed. Safe to repeat:
   * an observation that was already applied changes nothing.
   *
   * `NotFound`: no such session. `Rejected`: the module has no rules for
   * observations, the session belongs to another module, or the run was
   * superseded.
   */
  readonly observe: (input: ObserveInput) => Effect.Effect<ObserveResult, DetectionError>;
  /**
   * This run replaces every other detector run of the session: their events
   * are dropped from every read model, matches both found keep their ids,
   * and matches only the others found are no longer matches. Safe to repeat.
   */
  readonly supersede: (input: {
    readonly sessionId: Id;
    readonly runId: string;
  }) => Effect.Effect<{ readonly supersededRunIds: ReadonlyArray<string> }, DetectionError>;
  /**
   * Record a person's correction of a match. The caller has already checked
   * that the fields make sense for the match's game.
   */
  readonly correct: (
    matchId: Id,
    input: {
      readonly userId: string;
      readonly fields: Readonly<Record<string, unknown>>;
      /** Makes sending the same correction again harmless. */
      readonly idempotencyKey?: string;
    },
  ) => Effect.Effect<void, DetectionError>;
}

export class Detection extends Context.Service<Detection, DetectionShape>()("SmashClips.Detection") {}
