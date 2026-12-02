/**
 * The workflows this server runs, and the events that start them. Adding a
 * workflow means adding it here: to the list (so the admin page can act on
 * its runs) and, if an event starts it, a trigger.
 *
 * To add one (DECISIONS.md D39 has the long version):
 *
 * 1. Put the decisions in plain functions and test those.
 * 2. Define the workflow next to them with `Workflow.make`: a name that
 *    never changes, a payload that is only the id of the thing it is about
 *    and `attempt`, `runKey` of the two as the `idempotencyKey`, and
 *    `SuspendOnFailure`.
 * 3. Make each piece of work a `step` (`steps.ts`): safe to do twice, a
 *    stable name, and nothing secret or short-lived in what it returns.
 * 4. Add it to `workflows` below, and a trigger if a domain event starts it.
 */
import { parseStreamId, type Id, type StoredEvent, type StreamKind } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import type * as Workflow from "effect/workflow/Workflow";
import type { WorkflowEngine } from "effect/workflow/WorkflowEngine";
import { SessionAssemblyWorkflow, SessionReassemblyWorkflow } from "../assembly/SessionAssemblyWorkflow.ts";
import { ClipRenderWorkflow } from "../clipper/ClipRenderWorkflow.ts";
import { SessionDetectionWorkflow } from "../detection/SessionDetectionWorkflow.ts";
import { MatchWatchableWorkflow } from "../matches/MatchWatchableWorkflow.ts";
import { RelayEmptyRoomWorkflow, RelayRoomCloseWorkflow } from "../relay/RoomWorkflows.ts";
import type { Trigger } from "./triggers.ts";

/** Every workflow, whether or not this deployment starts runs of it: an old run can still be looked after. */
export const workflows = [
  ClipRenderWorkflow,
  SessionAssemblyWorkflow,
  MatchWatchableWorkflow,
  // An admin's "assemble this session again" (D46); no event starts it.
  SessionReassemblyWorkflow,
  SessionDetectionWorkflow,
  // Effect's "any workflow" type does not accept a concrete one's `execute` (4.1.7), hence the cast.
] as unknown as ReadonlyArray<Workflow.AnyWithProps>;

/**
 * The two waits of a night on the relay (`relay/RoomWorkflows.ts`, D43).
 * Listed apart because only a server with the relay chosen registers them;
 * the admin's list knows them either way (`everyWorkflow`), so a run left
 * over from a night on the relay can still be looked at.
 */
export const relayWorkflows = [RelayEmptyRoomWorkflow, RelayRoomCloseWorkflow] as unknown as ReadonlyArray<Workflow.AnyWithProps>;

/** What the admin's view of durable work is given: every workflow there is. */
export const everyWorkflow: ReadonlyArray<Workflow.AnyWithProps> = [...workflows, ...relayWorkflows];

/** The id of the stream an event is on, when it is a stream of this kind. */
const subjectOf = (event: StoredEvent, kind: StreamKind): Id | undefined => {
  const stream = parseStreamId(event.streamId);
  return stream?.kind === kind ? stream.id : undefined;
};

const onStream =
  (kind: StreamKind, start: (id: Id) => Effect.Effect<unknown, unknown, WorkflowEngine>) =>
  (event: StoredEvent): Effect.Effect<unknown, unknown, WorkflowEngine> => {
    const id = subjectOf(event, kind);
    // An event of this name on some other kind of stream is not ours to act on.
    return id === undefined ? Effect.void : start(id);
  };

/** A requested clip is rendered. From the beginning of the log: clips an earlier version left "rendering" are adopted. */
export const clipRequestedTrigger: Trigger<WorkflowEngine> = {
  name: "clip-render",
  eventType: "ClipRequested",
  from: "beginning",
  start: onStream("clip", (clipId) => ClipRenderWorkflow.execute({ clipId }, { discard: true })),
};

/** An ended night is finished off. From the beginning: nights an earlier version left "assembling" are adopted. */
export const sessionEndedTrigger: Trigger<WorkflowEngine> = {
  name: "session-assembly",
  eventType: "SessionEnded",
  from: "beginning",
  start: onStream("session", (sessionId) => SessionAssemblyWorkflow.execute({ sessionId }, { discard: true })),
};

/**
 * An ended match is made watchable. From the end of the log: switching the
 * feature on does not go back and make clips of every match ever played.
 */
export const matchEndedTrigger: Trigger<WorkflowEngine> = {
  name: "match-watchable",
  eventType: "MatchEnded",
  from: "now",
  start: onStream("match", (matchId) => MatchWatchableWorkflow.execute({ matchId }, { discard: true })),
};

/**
 * With the relay running the room: an ended night's room is seen through to
 * closed (`relay/RoomWorkflows.ts`). Whoever ends a night also starts this
 * run themselves; the log is what makes it certain. From the end of the log:
 * nights that ended before the relay was switched on have no room there.
 */
export const relayRoomCloseTrigger: Trigger<WorkflowEngine> = {
  name: "relay-room-close",
  eventType: "SessionEnded",
  from: "now",
  start: onStream("session", (room) => RelayRoomCloseWorkflow.execute({ room }, { discard: true })),
};

/**
 * An assembled night is watched by its game's detector, and that run then
 * counts instead of the live one (`detection/SessionDetectionWorkflow.ts`,
 * D47). From the end of the log: switching it on does not go back over
 * every night there has been; an admin can ask for one.
 */
export const sessionAssembledTrigger: Trigger<WorkflowEngine> = {
  name: "session-detection",
  eventType: "SessionAssembled",
  from: "now",
  start: onStream("session", (sessionId) => SessionDetectionWorkflow.execute({ sessionId }, { discard: true })),
};
