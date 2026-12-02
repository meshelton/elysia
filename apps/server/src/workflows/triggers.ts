/**
 * Starting workflows from the event log (DECISIONS.md D39).
 *
 * A trigger names one event type and what to start when one is recorded:
 * `ClipRequested` starts the clip's render, `SessionEnded` the night's
 * assembly, `MatchEnded` the match's workflow. Each trigger reads the log in
 * order and remembers how far it has come in `workflow_triggers`.
 *
 * Why not simply start the workflow where the command is sent? That is done
 * too, where it makes the site answer sooner, but it is two writes with a
 * gap between them: the process can die after the event is recorded and
 * before the workflow is started, and then nothing would ever start it. The
 * log is the one thing that is certainly written, so the log is what starts
 * work. This is what replaced "at start-up, look for clips still rendering".
 *
 * The rules a trigger keeps:
 *
 * - **At least once.** The position is saved after the workflow has been
 *   started, so a crash in between starts it again.
 * - **Never twice.** A workflow's run is keyed by the thing it is about (the
 *   clip's id, the session's id, the match's id), so starting it again is
 *   the same run. That also makes a second server process, or a start that
 *   also happened in a request handler, harmless.
 * - **In order, and stuck rather than skipping.** If a start fails (the
 *   database is away) the trigger stays where it is and tries again.
 * - **A new trigger starts at the beginning of the log or at its end**, as it
 *   says. From the beginning adopts work an earlier version left unfinished;
 *   the workflows themselves skip what is already done. From the end is for
 *   a feature that should only apply from the moment it is switched on.
 */
import type { StoredEvent } from "@smash-clips/core";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Migrator from "effect/sql/Migrator";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import { EventStore } from "../services/EventStore.ts";
import { safeReason } from "./steps.ts";

export interface Trigger<R = never> {
  /** The key of its position. Changing it makes a new trigger. */
  readonly name: string;
  readonly eventType: string;
  /** Where a trigger that has never run begins. */
  readonly from: "beginning" | "now";
  /** Starts the workflow for this event. Must be harmless to do twice. Failing keeps the trigger at this event. */
  readonly start: (event: StoredEvent) => Effect.Effect<unknown, unknown, R>;
}

export interface TriggerStatus {
  readonly name: string;
  readonly eventType: string;
  /** The `globalSeq` of the last event looked at. */
  readonly position: number;
  /** The log's newest event. A trigger well behind it for long is stuck. */
  readonly head: number;
}

export interface WorkflowTriggersShape {
  readonly status: Effect.Effect<ReadonlyArray<TriggerStatus>>;
  /**
   * Look at everything in the log now. The background loop does this by
   * itself; tests step by hand. Fails with whatever stopped a start.
   */
  readonly catchUp: Effect.Effect<void, unknown>;
}

export class WorkflowTriggers extends Context.Service<WorkflowTriggers, WorkflowTriggersShape>()(
  "SmashClips.WorkflowTriggers",
) {}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

export const TRIGGERS_TABLE = "workflow_triggers";
export const TRIGGER_MIGRATIONS_TABLE = "workflow_trigger_migrations";

/** Applied in id order, each exactly once. Never edit one that has shipped: add a new one instead. */
const migrations: Record<string, Effect.Effect<void, SqlError, SqlClient>> = {
  "1_create_workflow_triggers": Effect.gen(function* () {
    const sql = yield* SqlClient;
    // One row per trigger: the last event of the log it has looked at.
    yield* sql`
      create table workflow_triggers (
        name text primary key,
        last_seq bigint not null,
        updated_at timestamptz not null default now()
      )`;
  }),
};

/**
 * Brings the triggers' own table up to date, with its own bookkeeping table
 * like the event store's and the read side's. (The engine's tables are
 * migrated by the engine itself: see `engine.ts`.)
 */
export const migrateTriggers = Migrator.make({})({
  loader: Migrator.fromRecord(migrations),
  table: TRIGGER_MIGRATIONS_TABLE,
});

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

export interface TriggerOptions {
  /** Events read per look. */
  readonly batchSize?: number;
  /** How long to wait for an `appended` signal before looking anyway. Default 1 second. */
  readonly pollInterval?: Duration.Input;
}

export const makeWorkflowTriggers = <R>(
  triggers: ReadonlyArray<Trigger<R>>,
  options: TriggerOptions = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const store = yield* EventStore;
    const services = yield* Effect.context<R>();
    const batchSize = options.batchSize ?? 200;
    const pollInterval = options.pollInterval ?? "1 second";

    yield* migrateTriggers;
    const head = yield* store.head;
    const entries = yield* Effect.forEach(triggers, (trigger) =>
      Effect.gen(function* () {
        yield* sql`
          insert into workflow_triggers (name, last_seq) values (${trigger.name}, ${trigger.from === "now" ? head : 0})
          on conflict (name) do nothing`;
        const rows = yield* sql<{ last_seq: number }>`
          select last_seq::float8 as last_seq from workflow_triggers where name = ${trigger.name}`;
        return { trigger, position: rows[0]!.last_seq, wake: yield* Queue.sliding<void>(1) };
      }),
    );

    // `greatest`: a second process running the same trigger never moves it back.
    const save = (name: string, position: number) =>
      sql`update workflow_triggers set last_seq = greatest(last_seq, ${position}), updated_at = now() where name = ${name}`;

    const catchUpOne = (entry: (typeof entries)[number]) =>
      Effect.gen(function* () {
        for (;;) {
          const events = yield* store.readAll({ after: entry.position, limit: batchSize });
          if (events.length === 0) return;
          let reached = entry.position;
          const started = yield* Effect.exit(
            Effect.forEach(
              events,
              (event) =>
                (event.type === entry.trigger.eventType ? entry.trigger.start(event) : Effect.void).pipe(
                  Effect.tap(() => Effect.sync(() => void (reached = event.globalSeq))),
                ),
              { discard: true },
            ),
          );
          // Keep what was started before a failure, so it is not all started again.
          if (reached > entry.position) {
            yield* save(entry.trigger.name, reached);
            entry.position = reached;
          }
          if (started._tag === "Failure") return yield* Effect.failCause(started.cause);
        }
      }).pipe(Effect.provideContext(services));

    const loop = (entry: (typeof entries)[number]) =>
      Effect.gen(function* () {
        yield* catchUpOne(entry).pipe(
          Effect.catchCause((cause) =>
            // Shutting down: let it through.
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning(`trigger ${entry.trigger.name} will try again: ${safeReason(cause)}`),
          ),
        );
        // The signal is only a hint and can be missed, so never wait on it alone.
        yield* Queue.take(entry.wake).pipe(Effect.timeoutOption(pollInterval));
      }).pipe(Effect.forever);

    const wakeAll = Effect.forEach(entries, (entry) => Queue.offer(entry.wake, undefined), { discard: true });

    return {
      status: store.head.pipe(
        // If the log cannot be read, say only what is known.
        Effect.catch(() => Effect.succeed(0)),
        Effect.map((newest) =>
          entries.map((entry) => ({
            name: entry.trigger.name,
            eventType: entry.trigger.eventType,
            position: entry.position,
            head: Math.max(newest, entry.position),
          })),
        ),
      ),
      catchUp: Effect.forEach(entries, catchUpOne, { discard: true }),
      run: Effect.forEach([Stream.runForEach(store.appended, () => wakeAll), ...entries.map(loop)], (effect) => effect, {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.andThen(Effect.never)),
    };
  });

/**
 * The triggers, running for as long as the layer lives. Put the workflows
 * they start underneath, so those are registered first.
 */
export const workflowTriggers = <R>(
  triggers: ReadonlyArray<Trigger<R>>,
  options: TriggerOptions = {},
) =>
  Layer.effect(
    WorkflowTriggers,
    Effect.gen(function* () {
      const made = yield* makeWorkflowTriggers(triggers, options);
      yield* Effect.forkScoped(made.run);
      return { status: made.status, catchUp: made.catchUp };
    }),
  );
