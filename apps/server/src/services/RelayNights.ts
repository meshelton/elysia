/**
 * The waiting the API does for a night on the relay
 * (`packages/core/src/relay.ts`, "When the API looks for itself"):
 *
 * - a room that emptied is looked at again after `RELAY_EMPTY_ROOM_SECONDS`
 *   and closed if nobody came back;
 * - a room that was asked to close is asked again every
 *   `RELAY_CLOSE_RESEND_SECONDS` until the relay has reported it closed;
 * - when the API or the relay starts, every night is looked at again.
 *
 * The waits are durable workflows (`relay/RoomWorkflows.ts`, DECISIONS.md
 * D39): they go on across a restart of the API. Starting one twice for the
 * same thing is the same run.
 */
import type { Id } from "@smash-clips/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { ReadModelError } from "./ReadModels.ts";
import type { RelayUnavailable } from "./Relay.ts";

export interface RelayNightsShape {
  /**
   * The room has nobody in it. `since` names the moment (a callback's id, or
   * the look that found it empty), so the same news twice is one wait.
   * Returns at once. Never fails.
   */
  readonly roomEmptied: (room: Id, since: string) => Effect.Effect<void>;
  /** See a room through to closed: ask the relay, and ask again until it has reported. Returns at once. Never fails. */
  readonly roomClosing: (room: Id) => Effect.Effect<void>;
  /**
   * Look at every night being recorded and every room the relay has open,
   * and put right what differs (`relay/reconcile.ts`). Safe to run twice.
   */
  readonly reconcile: Effect.Effect<void, RelayUnavailable | ReadModelError>;
}

export class RelayNights extends Context.Service<RelayNights, RelayNightsShape>()("SmashClips.RelayNights") {}
