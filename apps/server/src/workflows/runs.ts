/**
 * Looking after workflow runs: what is running, waiting or failed, and the
 * three things an admin can do to one (DECISIONS.md D39).
 *
 * - **Continue** a failed run: its failed step runs again, and the steps
 *   before it are not repeated. For trouble that has passed (storage was
 *   away, the event log could not be written).
 * - **Abandon** a run: it ends there. The workflow's own tidying runs (an
 *   abandoned clip is recorded as failed).
 * - **Restart** a run that failed, ended or was abandoned: a new run for the
 *   same thing starts from the first step, with nothing stored. For a
 *   failure that is in the stored answers themselves ("none of the
 *   recordings could be read"), which continuing would only repeat. The old
 *   run stays in the list; if it was parked as failed it is abandoned first.
 *
 * A restart is a new run and not the old one wiped clean, because the engine
 * keeps a run's signals in memory for a while after it stops: a run that was
 * abandoned and then started again under the same id was seen (in the tests
 * this decision came from) to be interrupted at once by its old signal. So
 * every workflow's payload carries an `attempt` (`steps.ts`), the run's key
 * includes it, and restarting is starting attempt n + 1.
 *
 * The engine has no listing of its own, so the list is read from its tables.
 * How a row reads as a status is `statusOf`, a plain function; the same
 * query is in docs/RUNNING.md for use with psql.
 */
import { timestamp, type WorkflowRun } from "@smash-clips/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Snowflake from "effect/cluster/Snowflake";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql/SqlClient";
import type * as Workflow from "effect/workflow/Workflow";
import { WorkflowEngine } from "effect/workflow/WorkflowEngine";
import { ENGINE_TABLE_PREFIX } from "./engine.ts";

// ---------------------------------------------------------------------------
// Plain logic
// ---------------------------------------------------------------------------

export type RunStatus =
  /** A step is at work, or the run is waiting for the server to start again. */
  | "running"
  /** Waiting on purpose: for a timer, or for another run. */
  | "waiting"
  /** A step failed. Waiting for an admin to continue, restart or abandon it. */
  | "failed"
  | "done"
  | "abandoned";

/**
 * One run, as the admin's API answers it (`WorkflowRun` in the core's model):
 * the workflow's name, the run's id, what it is about, its status, how it
 * ended or why it failed (one line, nothing secret), and its latest step.
 */
export type RunSummary = WorkflowRun;

const text = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (typeof value === "object" && value !== null) {
    const { step, message, reason } = value as { step?: unknown; message?: unknown; reason?: unknown };
    const said = message ?? reason;
    if (typeof said === "string") return typeof step === "string" ? `${step}: ${said}` : said;
  }
  return JSON.stringify(value) ?? "unknown";
};

/** A stored cause (a list of reasons) as one line. */
const causeText = (cause: unknown): string | undefined => {
  if (!Array.isArray(cause)) return undefined;
  const said = cause
    .filter((reason: { _tag?: unknown }) => reason._tag !== "Interrupt")
    .map((reason: { defect?: unknown; error?: unknown }) => text(reason.defect ?? reason.error));
  return said.length === 0 ? undefined : said.join("; ").slice(0, 500);
};

/**
 * What the engine's stored answer to a run says about it. `reply` is the
 * JSON in `workflow_engine_replies.payload` for the run's request, or
 * undefined when there is none yet.
 */
export const statusOf = (reply: unknown): { readonly status: RunStatus; readonly detail?: string } => {
  const value = (reply as { value?: { _tag?: unknown; failed?: unknown; cause?: unknown; exit?: unknown } } | undefined)?.value;
  if (value === undefined || value === null) return { status: "running" };
  if (value._tag === "Suspended") {
    if (value.failed !== true) return { status: "waiting" };
    const detail = causeText(value.cause);
    return { status: "failed", ...(detail === undefined ? {} : { detail }) };
  }
  const exit = value.exit as { _tag?: unknown; value?: unknown; cause?: unknown } | undefined;
  if (exit?._tag === "Success") {
    return { status: "done", ...(exit.value === null || exit.value === undefined ? {} : { detail: text(exit.value) }) };
  }
  const detail = causeText(exit?.cause);
  // Ended with nothing but an interrupt: someone abandoned it.
  return detail === undefined ? { status: "abandoned" } : { status: "failed", detail };
};

/** When the engine made an id of its own, which is when the thing it names happened. */
const timeOf = (id: string) => timestamp(new Date(Snowflake.timestamp(BigInt(id) as Snowflake.Snowflake)));

const parsed = (json: string | null): unknown => {
  if (json === null) return undefined;
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
};

interface RunRow {
  readonly entity_type: string;
  readonly entity_id: string;
  readonly payload: string | null;
  readonly id: string;
  readonly reply: string | null;
  readonly last_step: string | null;
  readonly last_id: string;
}

export const summaryOf = (row: RunRow): RunSummary => {
  const { status, detail } = statusOf(parsed(row.reply));
  const lastStep = (parsed(row.last_step) as { name?: unknown } | undefined)?.name;
  return {
    workflow: row.entity_type.slice("Workflow/".length),
    executionId: row.entity_id,
    subject: row.payload ?? "{}",
    status,
    ...(detail === undefined ? {} : { detail }),
    ...(typeof lastStep === "string" ? { lastStep } : {}),
    startedAt: timeOf(row.id),
    updatedAt: timeOf(row.last_id),
  };
};

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

/** No such run, or not one the action applies to. `message` says which, and is fit to show. */
export class RunActionRefused extends Schema.TaggedError<RunActionRefused>()("RunActionRefused", {
  message: Schema.String,
}) {}

export interface WorkflowRunsShape {
  /** Newest first. `status` narrows the list. */
  readonly list: (options?: {
    readonly status?: RunStatus;
    readonly limit?: number;
  }) => Effect.Effect<ReadonlyArray<RunSummary>>;
  readonly get: (workflow: string, executionId: string) => Effect.Effect<RunSummary | undefined>;
  readonly resume: (workflow: string, executionId: string) => Effect.Effect<RunSummary, RunActionRefused>;
  readonly abandon: (workflow: string, executionId: string) => Effect.Effect<RunSummary, RunActionRefused>;
  readonly restart: (workflow: string, executionId: string) => Effect.Effect<RunSummary, RunActionRefused>;
  /**
   * Starts a run for this payload (its first attempt). When that run exists
   * and is over (done, failed or abandoned), a new attempt is started, as
   * `restart` does; one still at work is refused.
   */
  readonly start: (definition: Workflow.AnyWithProps, payload: Record<string, unknown>) => Effect.Effect<RunSummary, RunActionRefused>;
}

export class WorkflowRuns extends Context.Service<WorkflowRuns, WorkflowRunsShape>()("SmashClips.WorkflowRuns") {}

const CLOCK_ENTITY = "Workflow/-/DurableClock";

/** `workflows` is every workflow this server runs: the actions need the definition, not only the name. */
export const workflowRuns = (
  workflows: ReadonlyArray<Workflow.AnyWithProps>,
): Layer.Layer<WorkflowRuns, never, SqlClient | WorkflowEngine> =>
  Layer.effect(
    WorkflowRuns,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const engine = yield* WorkflowEngine;
      const messages = sql(`${ENGINE_TABLE_PREFIX}_messages`);
      const replies = sql(`${ENGINE_TABLE_PREFIX}_replies`);

      /** Runs, newest first: all of them, or the one with this name and id. */
      const select = (limit: number, only?: { readonly entityType: string; readonly executionId: string }) =>
        sql<RunRow>`
          select m.entity_type, m.entity_id, m.payload, m.id::text as id, r.payload as reply,
            (select a.payload from ${messages} a
              where a.entity_type = m.entity_type and a.entity_id = m.entity_id and a.tag = 'activity'
              order by a.id desc limit 1) as last_step,
            (select greatest(max(a.id), max(a.last_reply_id))::text from ${messages} a
              where a.entity_type = m.entity_type and a.entity_id = m.entity_id) as last_id
          from ${messages} m
          left join ${replies} r on r.request_id = m.id and r.kind = 0
          where m.tag = 'run' and m.entity_type like 'Workflow/%' and m.entity_type <> ${CLOCK_ENTITY}
            and (${only?.entityType ?? null}::text is null or m.entity_type = ${only?.entityType ?? null})
            and (${only?.executionId ?? null}::text is null or m.entity_id = ${only?.executionId ?? null})
          order by m.id desc
          limit ${limit}`.pipe(Effect.map((rows) => rows.map(summaryOf)), Effect.orDie);

      const get: WorkflowRunsShape["get"] = (workflow, executionId) =>
        select(1, { entityType: `Workflow/${workflow}`, executionId }).pipe(Effect.map((rows) => rows[0]));

      const known = (workflow: string, executionId: string) =>
        Effect.gen(function* () {
          const definition = workflows.find((candidate) => candidate._tag === workflow);
          const run = yield* get(workflow, executionId);
          if (definition === undefined || run === undefined) {
            return yield* new RunActionRefused({ message: "there is no such run" });
          }
          return { definition, run };
        });

      const withEngine = Effect.provideService(WorkflowEngine, engine);

      /** The run as it is once the engine has acted on what was just asked. */
      const settled = (workflow: string, executionId: string, before: RunSummary, taken: (now: RunSummary) => boolean) =>
        Effect.gen(function* () {
          // The engine acts on a request a moment after it is made. Give it up to five seconds.
          for (let i = 0; i < 50; i++) {
            const now = yield* get(workflow, executionId);
            if (now !== undefined && taken(now)) return now;
            yield* Effect.sleep("100 millis");
          }
          return (yield* get(workflow, executionId)) ?? before;
        });

      return {
        list: (listOptions = {}) =>
          // The status is in the stored answer's JSON, so it is narrowed here, not in SQL.
          select(listOptions.status === undefined ? (listOptions.limit ?? 100) : 1000).pipe(
            Effect.map((runs) =>
              listOptions.status === undefined
                ? runs
                : runs.filter((run) => run.status === listOptions.status).slice(0, listOptions.limit ?? 100),
            ),
          ),
        get,

        resume: (workflow, executionId) =>
          Effect.gen(function* () {
            const { definition, run } = yield* known(workflow, executionId);
            if (run.status !== "failed" && run.status !== "waiting") {
              return yield* new RunActionRefused({ message: `the run is ${run.status}; only a failed or waiting run can be continued` });
            }
            yield* definition.resume(executionId).pipe(withEngine);
            // Running again, or already further: finished, or failed at a later moment.
            return yield* settled(workflow, executionId, run, (now) => now.status !== run.status || now.updatedAt !== run.updatedAt);
          }),

        abandon: (workflow, executionId) =>
          Effect.gen(function* () {
            const { definition, run } = yield* known(workflow, executionId);
            if (run.status === "done" || run.status === "abandoned") {
              return yield* new RunActionRefused({ message: `the run is already ${run.status}` });
            }
            yield* engine.interrupt(definition, executionId);
            return yield* settled(workflow, executionId, run, (now) => now.status === "abandoned" || now.status === "done");
          }),

        restart: (workflow, executionId) =>
          Effect.gen(function* () {
            const { definition, run } = yield* known(workflow, executionId);
            if (run.status === "running" || run.status === "waiting") {
              return yield* new RunActionRefused({ message: `the run is ${run.status}; abandon it first` });
            }
            // What the run was started with, and which try it was.
            const started = parsed(run.subject) as { readonly attempt?: unknown } | undefined;
            const payload = { ...started, attempt: (typeof started?.attempt === "number" ? started.attempt : 0) + 1 };
            const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(definition.payloadSchema)) as (
              input: unknown,
            ) => Effect.Effect<unknown, Schema.SchemaError>;
            const next = yield* decode(payload).pipe(
              Effect.mapError(() => new RunActionRefused({ message: "what the run was started with can no longer be read" })),
            );
            // A parked run would sit in the list as failed for ever. It is over: say so.
            if (run.status === "failed") {
              yield* engine.interrupt(definition, executionId);
              yield* settled(workflow, executionId, run, (now) => now.status === "abandoned");
            }
            const nextId = yield* (definition.execute(next, { discard: true }) as Effect.Effect<string, never, WorkflowEngine>).pipe(
              withEngine,
            );
            for (let i = 0; i < 50; i++) {
              const now = yield* get(workflow, nextId);
              if (now !== undefined) return now;
              yield* Effect.sleep("100 millis");
            }
            return yield* new RunActionRefused({ message: "the new run was started but is not in the list yet" });
          }),

        start: (definition, payload) =>
          Effect.gen(function* () {
            const workflow = definition._tag;
            if (!workflows.some((candidate) => candidate._tag === workflow)) {
              return yield* new RunActionRefused({ message: `${workflow} is not switched on here` });
            }
            // The newest attempt there is for this payload: the next one is started unless it is still at work.
            const idOf = (attempt: number) => definition.executionId({ ...payload, attempt } as never) as Effect.Effect<string>;
            let attempt = 0;
            let run = yield* get(workflow, yield* idOf(0));
            for (let next = 1; run !== undefined && next < 100; next++) {
              const later = yield* get(workflow, yield* idOf(next));
              if (later === undefined) break;
              attempt = next;
              run = later;
            }
            if (run !== undefined && (run.status === "running" || run.status === "waiting")) {
              return yield* new RunActionRefused({ message: `it is already ${run.status}` });
            }
            const wanted = run === undefined ? attempt : attempt + 1;
            const executionId = yield* idOf(wanted);
            yield* (definition.execute({ ...payload, attempt: wanted } as never, { discard: true }) as Effect.Effect<string, never, WorkflowEngine>).pipe(withEngine);
            for (let i = 0; i < 50; i++) {
              const now = yield* get(workflow, executionId);
              if (now !== undefined) return now;
              yield* Effect.sleep("100 millis");
            }
            return yield* new RunActionRefused({ message: "the run was started but is not in the list yet" });
          }),
      };
    }),
  );
