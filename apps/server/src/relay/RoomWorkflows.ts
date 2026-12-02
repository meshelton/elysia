/**
 * The two waits of a night on the relay, as durable workflows (DECISIONS.md
 * D39 for the pattern, D43 for these), and `RelayNights` over them.
 *
 * `RelayEmptyRoom`, one run per room and moment it emptied
 * (`packages/core/src/relay.ts`, the `room-emptied` callback):
 *
 *   wait            `RELAY_EMPTY_ROOM_SECONDS`, a durable timer
 *   check           ask the relay for the room: is anyone there now?
 *   end             nobody came back (or the relay no longer has the room):
 *                   end the session if it is still being recorded
 *   then            start `RelayRoomClose` for the room
 *
 * `RelayRoomClose`, one run per room ("after a close it waits for
 * `room-closed` and sends the close again every `RELAY_CLOSE_RESEND_SECONDS`
 * until it comes"):
 *
 *   close/<n>       has the relay's report arrived (`roomClosedReported`)?
 *                   If not, ask the relay to close the room
 *   wait/<n>        `RELAY_CLOSE_RESEND_SECONDS`, then look again
 *
 * It is started by whoever ends a night (the admin's stop, the empty-room
 * wait) and, to be certain, by `SessionEnded` on the event log
 * (`workflows/installed.ts`). A night the relay's own report ended finds the
 * report already there and asks for nothing.
 *
 * Every step is safe to do twice: the session's end carries an idempotency
 * key, and the relay takes every command twice. Nothing a step stores is
 * secret: a room's id and a word.
 */
import {
  Id,
  RELAY_CLOSE_RESEND_SECONDS,
  RELAY_EMPTY_ROOM_SECONDS,
  relayIdempotencyKey,
  relayKeys,
} from "@smash-clips/core";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as DurableClock from "effect/workflow/DurableClock";
import * as Workflow from "effect/workflow/Workflow";
import { WorkflowEngine } from "effect/workflow/WorkflowEngine";
import { SessionCommands, type SessionCommandsShape } from "../services/Commands.ts";
import { MediaStore, type MediaStoreShape } from "../services/MediaStore.ts";
import { ReadModels, type ReadModelsShape } from "../services/ReadModels.ts";
import { Relay, type RelayShape } from "../services/Relay.ts";
import { RelayNights, type RelayNightsShape } from "../services/RelayNights.ts";
import { Attempt, runKey, step, StepFailed } from "../workflows/steps.ts";
import { roomClosedReported } from "./night.ts";
import { reconcileRelay } from "./reconcile.ts";

// ---------------------------------------------------------------------------
// The workflows and what their steps store
// ---------------------------------------------------------------------------

export const RelayEmptyRoomWorkflow = Workflow.make("RelayEmptyRoom", {
  payload: { room: Id, since: Schema.String, attempt: Attempt },
  success: Schema.Literals(["closed", "occupied", "unknown"]),
  error: StepFailed,
  idempotencyKey: ({ room, since, attempt }) => runKey(`${room}/${since}`, attempt),
}).annotate(Workflow.SuspendOnFailure, true);

export const RelayRoomCloseWorkflow = Workflow.make("RelayRoomClose", {
  payload: { room: Id, attempt: Attempt },
  success: Schema.Literal("reported"),
  error: StepFailed,
  idempotencyKey: ({ room, attempt }) => runKey(room, attempt),
}).annotate(Workflow.SuspendOnFailure, true);

const Checked = Schema.Literals(["empty", "occupied", "unknown"]);
const Asked = Schema.Literals(["reported", "asked", "unreachable"]);

export interface RelayNightsOptions {
  /** How long a room may stay empty before it is closed. Default `RELAY_EMPTY_ROOM_SECONDS`. */
  readonly emptyRoomSeconds?: number;
  /** How long to wait for the relay's report before asking for the close again. Default `RELAY_CLOSE_RESEND_SECONDS`. */
  readonly closeResendSeconds?: number;
  /** After asking this many times the run is parked for a person. Default 240: four hours at the default wait. */
  readonly maxCloseAsks?: number;
}

// ---------------------------------------------------------------------------
// The steps
// ---------------------------------------------------------------------------

interface Parts {
  readonly relay: RelayShape;
  readonly readModels: ReadModelsShape;
  readonly media: MediaStoreShape;
  readonly commands: SessionCommandsShape;
}

const makeSteps = ({ relay, readModels, media, commands }: Parts) => ({
  /** Is anyone in the room now? `unknown` when the relay cannot be asked: its next start looks at every room again. */
  check: (room: Id) =>
    step({
      name: "check",
      success: Checked,
      execute: relay.room(room).pipe(
        // A room the relay no longer has is as empty as a room can be.
        Effect.map((state) => (state === undefined || state.peers.length === 0 ? ("empty" as const) : ("occupied" as const))),
        Effect.catchTag("RelayUnavailable", () => Effect.succeed("unknown" as const)),
        Effect.annotateLogs({ room }),
      ),
    }),

  /** Ends the room's session, if it has one that is still being recorded. */
  end: (room: Id, since: string) =>
    step({
      name: "end",
      success: Schema.Void,
      attempts: 3,
      execute: Effect.gen(function* () {
        yield* readModels.caughtUp;
        const session = yield* readModels.getSession(room);
        if (session === undefined || session.status !== "recording") return;
        yield* Effect.logInfo("everyone left and nobody came back: ending the night");
        // Never before the session's own start, which is on the relay's clock.
        const endedAt = new Date(Math.max(yield* Clock.currentTimeMillis, Date.parse(session.startedAt)));
        yield* commands
          .end(room, { endedAt }, { cause: { _tag: "System" }, idempotencyKey: relayIdempotencyKey(since, "end") })
          .pipe(Effect.catchTags({ NotFound: () => Effect.void, Rejected: () => Effect.void }));
      }).pipe(Effect.annotateLogs({ room })),
    }),

  /** One look, and one ask if the report is not there yet. */
  close: (room: Id, n: number) =>
    step({
      name: `close/${n}`,
      success: Asked,
      attempts: 3,
      execute: Effect.gen(function* () {
        yield* readModels.caughtUp;
        const session = yield* readModels.getSession(room);
        const finished = (yield* media.list(relayKeys.recorded(room))).some((object) => object.key === relayKeys.recorded(room));
        const files = finished ? (yield* media.list(relayKeys.filePrefix(room))).map((object) => object.key) : [];
        if (roomClosedReported({ finished, files, session })) return "reported" as const;
        // Asking again is what finishes a room whose relay died while making
        // its files, and what has a report that was lost sent again.
        return yield* relay.closeRoom(room).pipe(
          Effect.as("asked" as const),
          Effect.catchTag("RelayUnavailable", () => Effect.succeed("unreachable" as const)),
        );
      }).pipe(Effect.annotateLogs({ room })),
    }),
});

// ---------------------------------------------------------------------------
// The bodies: which step follows which
// ---------------------------------------------------------------------------

const emptyRoomBody = (steps: ReturnType<typeof makeSteps>, options: RelayNightsOptions) =>
  Effect.fn(function* ({ room, since }: { readonly room: Id; readonly since: string }) {
    yield* DurableClock.sleep({
      name: "wait",
      duration: Duration.seconds(options.emptyRoomSeconds ?? RELAY_EMPTY_ROOM_SECONDS),
    });
    const found = yield* steps.check(room);
    if (found !== "empty") return found;
    // The session first: from here on the night is over whatever happens to the room.
    yield* steps.end(room, since);
    // A run of its own, not awaited: this one's work is done.
    yield* RelayRoomCloseWorkflow.execute({ room }, { discard: true, detached: true });
    return "closed" as const;
  });

const closeBody = (steps: ReturnType<typeof makeSteps>, options: RelayNightsOptions) =>
  Effect.fn(function* ({ room }: { readonly room: Id }) {
    const maxAsks = options.maxCloseAsks ?? 240;
    for (let n = 1; ; n++) {
      if ((yield* steps.close(room, n)) === "reported") return "reported" as const;
      if (n >= maxAsks) {
        return yield* new StepFailed({
          step: `close/${n}`,
          message: `the relay had still not reported the room closed after it was asked ${n} times`,
        });
      }
      yield* DurableClock.sleep({
        name: `wait/${n}`,
        duration: Duration.seconds(options.closeResendSeconds ?? RELAY_CLOSE_RESEND_SECONDS),
      });
    }
  });

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

/** Registers both workflows and provides `RelayNights` over them. */
export const relayNights = (
  options: RelayNightsOptions = {},
): Layer.Layer<RelayNights, never, Relay | ReadModels | MediaStore | SessionCommands | WorkflowEngine> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const parts: Parts = {
        relay: yield* Relay,
        readModels: yield* ReadModels,
        media: yield* MediaStore,
        commands: yield* SessionCommands,
      };
      const engine = yield* WorkflowEngine;
      const steps = makeSteps(parts);

      /** Starting a run never fails a caller: the log and the relay's next start both bring the work back. */
      const started = (what: string, start: Effect.Effect<unknown, unknown, WorkflowEngine>) =>
        start.pipe(
          Effect.provideService(WorkflowEngine, engine),
          Effect.asVoid,
          Effect.catchCause((cause) => Effect.logError(`could not start ${what}`, cause)),
        );

      const service: RelayNightsShape = {
        roomEmptied: (room, since) =>
          started("the wait for an empty room", RelayEmptyRoomWorkflow.execute({ room, since }, { discard: true })).pipe(
            Effect.annotateLogs({ room }),
          ),
        roomClosing: (room) =>
          started("the close of a room", RelayRoomCloseWorkflow.execute({ room }, { discard: true })).pipe(
            Effect.annotateLogs({ room }),
          ),
        reconcile: Effect.suspend(() => reconcileRelay(service)).pipe(
          Effect.provideService(Relay, parts.relay),
          Effect.provideService(ReadModels, parts.readModels),
        ),
      };
      return Layer.mergeAll(
        RelayEmptyRoomWorkflow.toLayer(emptyRoomBody(steps, options)),
        RelayRoomCloseWorkflow.toLayer(closeBody(steps, options)),
        Layer.succeed(RelayNights, service),
      );
    }),
  );

/**
 * One look at the relay as the server starts: the API may have been away
 * while a night went on. In the background, so the server starts whether or
 * not the relay is there; when the relay starts later it says so
 * (`relay-started`), and that looks again.
 */
export const lookAtRelayAtStart: Layer.Layer<never, never, RelayNights> = Layer.effectDiscard(
  Effect.gen(function* () {
    const nights = yield* RelayNights;
    yield* Effect.forkScoped(
      nights.reconcile.pipe(
        Effect.catchCause((cause) => Effect.logWarning("could not look at the relay at start-up; its next start will", cause)),
      ),
    );
  }),
);
