/**
 * The projection runner: reads the event log in order and feeds each
 * projection its events.
 *
 * The rules it keeps:
 *
 * - **Exactly once.** A batch's table changes and the projection's checkpoint
 *   ("last applied `globalSeq`") commit in one database transaction. After a
 *   crash the checkpoint says exactly what the tables contain, so no event is
 *   applied twice and none is skipped.
 * - **One writer at a time.** The transaction first locks the checkpoint row
 *   and compares it with the position the batch was read from. If another
 *   runner (a second server process, or a rebuild) moved it, the batch is
 *   dropped and this runner continues from the stored position.
 * - **Unwanted events cost nothing.** An event type with no handler is not
 *   decoded, and the checkpoint still moves past it. That is what lets a game
 *   module's events flow past a projection that has never heard of them.
 * - **A bad event stops its projection.** If an event a handler wants cannot
 *   be decoded, or the handler says it can never apply it, that projection
 *   stops just before the event: everything earlier is committed,
 *   the failure is logged and shown by `status`, and the other projections
 *   carry on. Skipping the event instead would quietly leave the read models
 *   wrong, and events after it may depend on it. Reads keep answering from
 *   the last good state. A restart or a `rebuild` tries again, which is what
 *   one wants after deploying the missing upcaster or fix.
 * - **Trouble that may pass is retried.** A failed read of the log or a
 *   database error rolls the batch back, and the next wake-up tries again.
 */
import type { StoredEvent } from "@smash-clips/core";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { EventStore, type EventStoreError } from "../services/EventStore.ts";
import type { Projection } from "./Projection.ts";

/** Why a projection stopped, and at which event. */
export class ProjectionFailure extends Schema.TaggedError<ProjectionFailure>()("ProjectionFailure", {
  projection: Schema.String,
  globalSeq: Schema.Int,
  eventType: Schema.String,
  streamId: Schema.String,
  message: Schema.String,
}) {}

export class UnknownProjection extends Schema.TaggedError<UnknownProjection>()("UnknownProjection", {
  name: Schema.String,
}) {}

export interface ProjectionStatus {
  readonly name: string;
  /** The `globalSeq` of the last event applied (or skipped as unwanted). 0: nothing yet. */
  readonly position: number;
  /** Set when the projection has stopped at an event it cannot apply. */
  readonly failure?: ProjectionFailure;
}

export interface ProjectionRunnerOptions {
  readonly projections: ReadonlyArray<Projection>;
  /** Events read and committed per transaction. */
  readonly batchSize?: number;
  /** How long to wait for an `appended` signal before looking anyway. */
  readonly pollInterval?: Duration.Input;
  /**
   * How many times in a row a batch may fail with a database or log error
   * before its projection is stopped and reported. Default 30, which at the
   * default poll interval rides out half a minute of database trouble.
   */
  readonly maxRetries?: number;
}

export interface ProjectionRunnerShape {
  /** Apply everything in the log now, for every projection that has not stopped. */
  readonly catchUp: Effect.Effect<void, EventStoreError | SqlError>;
  /**
   * The background loop: catch up, then wait for an `appended` signal or the
   * poll interval, forever. `ProjectionRunner.layer` forks it; tests that
   * want to step by hand call `catchUp` instead.
   */
  readonly run: Effect.Effect<never>;
  /**
   * Empty the projection's tables, reset its checkpoint and replay the log
   * from the start. Also clears a failure. The emptying commits first and the
   * replay follows in batches, so readers see the projection fill up again
   * while it runs.
   */
  readonly rebuild: (name: string) => Effect.Effect<void, UnknownProjection | EventStoreError | SqlError>;
  readonly status: Effect.Effect<ReadonlyArray<ProjectionStatus>>;
  /**
   * Wait until every projection has applied the log up to `globalSeq`, or has
   * stopped on a failure (waiting for that one would be pointless). Gives up
   * after `timeout`. True when everything really is that far.
   */
  readonly caughtUpTo: (globalSeq: number, timeout?: Duration.Input) => Effect.Effect<boolean>;
}

interface Entry {
  readonly projection: Projection;
  readonly state: SubscriptionRef.SubscriptionRef<ProjectionStatus>;
  /** Keeps the loop, `catchUp` and `rebuild` from interleaving in this process. */
  readonly lock: Semaphore.Semaphore;
  /** Holds at most one pending "look at the log" request. */
  readonly wake: Queue.Queue<void>;
}

/** One event of a batch, ready to apply. */
interface Step {
  readonly event: StoredEvent;
  /** Absent when no handler wants the event. */
  readonly apply?: Effect.Effect<void, SqlError | ProjectionFailure, SqlClient>;
}

export const makeProjectionRunner = (
  options: ProjectionRunnerOptions,
): Effect.Effect<ProjectionRunnerShape, SqlError, SqlClient | EventStore> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const store = yield* EventStore;
    const batchSize = options.batchSize ?? 200;
    const pollInterval = options.pollInterval ?? "1 second";
    const maxRetries = options.maxRetries ?? 30;

    const names = new Set<string>();
    for (const { name } of options.projections) {
      if (names.has(name)) throw new Error(`projection ${name} is defined twice`);
      names.add(name);
    }

    // Resume: start from what the tables already contain.
    const stored = yield* sql<{ name: string; last_seq: number }>`
      select name, last_seq::float8 as last_seq from projection_checkpoints`;
    const entries: ReadonlyArray<Entry> = yield* Effect.forEach(options.projections, (projection) =>
      Effect.gen(function* () {
        const position = stored.find((row) => row.name === projection.name)?.last_seq ?? 0;
        return {
          projection,
          state: yield* SubscriptionRef.make<ProjectionStatus>({ name: projection.name, position }),
          lock: yield* Semaphore.make(1),
          wake: yield* Queue.sliding<void>(1),
        };
      }),
    );

    const failureAt = (projection: Projection, event: StoredEvent, message: string) =>
      new ProjectionFailure({
        projection: projection.name,
        globalSeq: event.globalSeq,
        eventType: event.type,
        streamId: event.streamId,
        message,
      });

    /** Lock the projection's checkpoint row for the rest of the transaction and return its value. */
    const lockCheckpoint = (name: string) =>
      Effect.gen(function* () {
        // The row must exist before it can be locked.
        yield* sql`insert into projection_checkpoints (name, last_seq) values (${name}, 0) on conflict (name) do nothing`;
        const rows = yield* sql<{ last_seq: number }>`
          select last_seq::float8 as last_seq from projection_checkpoints where name = ${name} for update`;
        return rows[0]!.last_seq;
      });

    const saveCheckpoint = (name: string, position: number) =>
      sql`update projection_checkpoints set last_seq = ${position}, updated_at = now() where name = ${name}`;

    /**
     * Decode the events handlers want. Stops at the first event that will
     * not decode: the steps before it can still be applied.
     */
    const prepare = (projection: Projection, events: ReadonlyArray<StoredEvent>) =>
      Effect.gen(function* () {
        const steps: Step[] = [];
        for (const event of events) {
          const handler = projection.handlers[event.type];
          if (!handler) {
            steps.push({ event });
            continue;
          }
          const decoded = yield* projection.decode(event).pipe(
            Effect.map((value) => ({ ok: true as const, value })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, message: error.message })),
          );
          if (!decoded.ok) return { steps, failure: failureAt(projection, event, decoded.message) };
          steps.push({
            event,
            apply: handler(decoded.value).pipe(
              Effect.catchTag("ProjectionHandlerError", (error) =>
                Effect.fail(failureAt(projection, event, error.message)),
              ),
            ),
          });
        }
        return { steps, failure: undefined };
      });

    /**
     * Apply the steps and move the checkpoint, all or nothing. Returns the
     * projection's position afterwards: the last step's, or wherever another
     * runner had put it (then nothing was applied here).
     */
    const commit = (projection: Projection, readFrom: number, steps: ReadonlyArray<Step>) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const checkpoint = yield* lockCheckpoint(projection.name);
          if (checkpoint !== readFrom) return checkpoint;
          for (const step of steps) {
            if (step.apply) yield* step.apply;
          }
          const position = steps[steps.length - 1]!.event.globalSeq;
          yield* saveCheckpoint(projection.name, position);
          return position;
        }).pipe(Effect.provideService(SqlClient, sql)),
      );

    /**
     * `commit`, but when a handler refuses an event, commit the steps before
     * it instead, so a refused event leaves the projection in the same place
     * as one that will not decode: just before it.
     */
    const commitGood = (
      projection: Projection,
      readFrom: number,
      steps: ReadonlyArray<Step>,
    ): Effect.Effect<{ readonly position: number; readonly failure?: ProjectionFailure }, SqlError> =>
      steps.length === 0
        ? Effect.succeed({ position: readFrom })
        : commit(projection, readFrom, steps).pipe(
            Effect.map((position) => ({ position })),
            Effect.catchTag("ProjectionFailure", (failure) =>
              commitGood(
                projection,
                readFrom,
                steps.filter((step) => step.event.globalSeq < failure.globalSeq),
              ).pipe(Effect.map((earlier) => ({ position: earlier.position, failure: earlier.failure ?? failure }))),
            ),
          );

    const stop = (entry: Entry, failure: ProjectionFailure) =>
      Effect.gen(function* () {
        yield* SubscriptionRef.update(entry.state, (state) => ({ ...state, failure }));
        yield* Effect.logError(
          `projection ${failure.projection} stopped at event ${failure.globalSeq} (${failure.eventType} on ${failure.streamId}): ${failure.message}`,
        );
      });

    /** Call with the entry's lock held. */
    const catchUpLocked = (entry: Entry): Effect.Effect<void, EventStoreError | SqlError> =>
      Effect.gen(function* () {
        for (;;) {
          const state = yield* SubscriptionRef.get(entry.state);
          if (state.failure) return;
          const events = yield* store.readAll({ after: state.position, limit: batchSize });
          if (events.length === 0) return;
          const { steps, failure } = yield* prepare(entry.projection, events);
          const committed = yield* commitGood(entry.projection, state.position, steps);
          yield* SubscriptionRef.update(entry.state, (current) => ({ ...current, position: committed.position }));
          const stopAt = committed.failure ?? failure;
          const applied = committed.failure
            ? steps.filter((step) => step.event.globalSeq < committed.failure!.globalSeq)
            : steps;
          const expected = applied.length > 0 ? applied[applied.length - 1]!.event.globalSeq : state.position;
          // Another runner had moved the checkpoint, so nothing was applied here: read again from there.
          if (committed.position !== expected) continue;
          if (stopAt) return yield* stop(entry, stopAt);
        }
      });

    const catchUpOne = (entry: Entry) => Semaphore.withPermit(entry.lock, catchUpLocked(entry));

    const wakeAll = Effect.forEach(entries, (entry) => Queue.offer(entry.wake, undefined), { discard: true });

    /**
     * Stop a projection for a reason that is not one event's fault to name:
     * code that threw, or an error that kept coming back.
     */
    const stopForCause = (entry: Entry, message: string) =>
      SubscriptionRef.get(entry.state).pipe(
        Effect.flatMap((state) =>
          stop(
            entry,
            new ProjectionFailure({
              projection: entry.projection.name,
              // The first event of the batch that could not be applied.
              globalSeq: state.position + 1,
              eventType: "unknown",
              streamId: "unknown",
              message,
            }),
          ),
        ),
      );

    const describeCause = (cause: Cause.Cause<unknown>): string => {
      const squashed = Cause.squash(cause);
      return squashed instanceof Error ? squashed.message : String((squashed as { message?: unknown })?.message ?? squashed);
    };

    const loop = (entry: Entry) => {
      // Failed attempts in a row at the same batch. A connection blip clears
      // in a try or two; an error that survives this many is not going away.
      let failedInARow = 0;
      return Effect.gen(function* () {
        yield* catchUpOne(entry).pipe(
          Effect.tap(() => Effect.sync(() => void (failedInARow = 0))),
          Effect.catchCause((cause) => {
            // Shutting down: let it through.
            if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
            const message = describeCause(cause);
            // Code that threw (a handler, an upcaster) will throw again. Stop
            // this projection and say so; the others carry on.
            if (Cause.hasDies(cause)) return stopForCause(entry, `unexpected error: ${message}`);
            failedInARow += 1;
            if (failedInARow >= maxRetries) {
              return stopForCause(entry, `gave up after ${failedInARow} failed attempts: ${message}`);
            }
            return Effect.logWarning(`projection ${entry.projection.name} will retry: ${message}`);
          }),
        );
        // The signal is only a hint and can be missed, so never wait on it alone.
        yield* Queue.take(entry.wake).pipe(Effect.timeoutOption(pollInterval));
      }).pipe(Effect.forever);
    };

    const run = Effect.forEach(
      [Stream.runForEach(store.appended, () => wakeAll), ...entries.map(loop)],
      (effect) => effect,
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.andThen(Effect.never));

    const rebuild: ProjectionRunnerShape["rebuild"] = (name) =>
      Effect.gen(function* () {
        const entry = entries.find((candidate) => candidate.projection.name === name);
        if (!entry) return yield* new UnknownProjection({ name });
        yield* Semaphore.withPermit(
          entry.lock,
          Effect.gen(function* () {
            yield* sql.withTransaction(
              Effect.gen(function* () {
                // Holding the row keeps other runners out until the tables are empty and the checkpoint says so.
                yield* lockCheckpoint(name);
                for (const table of entry.projection.tables) yield* sql`truncate table ${sql(table)}`;
                yield* saveCheckpoint(name, 0);
              }),
            );
            yield* SubscriptionRef.set(entry.state, { name, position: 0 });
            yield* catchUpLocked(entry);
          }),
        );
      });

    const caughtUpTo: ProjectionRunnerShape["caughtUpTo"] = (globalSeq, timeout = "2 seconds") =>
      Effect.gen(function* () {
        // Do not depend on the store's signal having arrived yet.
        yield* wakeAll;
        yield* Effect.forEach(
          entries,
          (entry) =>
            SubscriptionRef.changes(entry.state).pipe(
              Stream.filter((state) => state.position >= globalSeq || state.failure !== undefined),
              Stream.runHead,
            ),
          { concurrency: "unbounded", discard: true },
        ).pipe(Effect.timeoutOption(timeout));
        return entries.every((entry) => SubscriptionRef.getUnsafe(entry.state).position >= globalSeq);
      });

    return {
      catchUp: Effect.forEach(entries, catchUpOne, { concurrency: "unbounded", discard: true }),
      run,
      rebuild,
      status: Effect.forEach(entries, (entry) => SubscriptionRef.get(entry.state)),
      caughtUpTo,
    };
  });

export class ProjectionRunner extends Context.Service<ProjectionRunner, ProjectionRunnerShape>()(
  "SmashClips.ProjectionRunner",
) {
  /** A runner whose background loop lives as long as the layer. The checkpoint table must already exist. */
  static readonly layer = (
    options: ProjectionRunnerOptions,
  ): Layer.Layer<ProjectionRunner, SqlError, SqlClient | EventStore> =>
    Layer.effect(
      ProjectionRunner,
      Effect.gen(function* () {
        const runner = yield* makeProjectionRunner(options);
        yield* Effect.forkScoped(runner.run);
        return runner;
      }),
    );
}
