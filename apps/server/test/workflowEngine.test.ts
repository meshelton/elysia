/**
 * What the workflow engine promises, shown on a toy workflow: the engine is
 * Effect's own and these are the behaviours the real workflows are built on
 * (DECISIONS.md D39). It runs in this process, on a test Postgres, with no
 * second process: each `server` below is the engine starting, and stopping
 * it while a step is at work stands in for the process dying there.
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import * as DurableClock from "effect/workflow/DurableClock";
import * as Workflow from "effect/workflow/Workflow";
import type { WorkflowEngine, WorkflowInstance } from "effect/workflow/WorkflowEngine";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { freshDatabase } from "../src/testing/postgres.ts";
import { queryRows, testWorkflowEngine } from "../src/testing/workflows.ts";
import { ENGINE_TABLE_PREFIX } from "../src/workflows/engine.ts";
import { workflowRuns, WorkflowRuns } from "../src/workflows/runs.ts";
import { Attempt, runKey, safeReason, step, StepFailed, StepHooks } from "../src/workflows/steps.ts";

vi.setConfig({ testTimeout: 30_000 });

/** What the steps did, across every server of one test: the world outside the engine. */
interface Counts {
  ran: Array<string>;
  finalized: Array<string>;
}

const Toy = Workflow.make("Toy", {
  payload: { id: Schema.String, attempt: Attempt },
  success: Schema.String,
  error: StepFailed,
  idempotencyKey: ({ id, attempt }) => runKey(id, attempt),
}).annotate(Workflow.SuspendOnFailure, true);

/** A step that notes that it ran and returns its name. `fail` makes it fail while it is true. */
const noting = (counts: Counts, name: string, options: { readonly fail?: () => boolean } = {}) =>
  step({
    name,
    success: Schema.String,
    execute: Effect.suspend(() => {
      counts.ran.push(name);
      return options.fail?.() ? Effect.fail(new Error(`could not ${name} via https://bucket.example/x?X-Amz-Signature=secret`)) : Effect.succeed(name);
    }),
  });

type Body = (payload: { readonly id: string; readonly attempt?: number }) => Effect.Effect<string, StepFailed, WorkflowEngine | WorkflowInstance>;

/**
 * An engine with the toy workflow registered as `body`. `stopAt` blocks
 * for ever at that point of that step, which is where `stop()` then "kills"
 * the server.
 */
const server = (databaseUrl: string, body: Body, stopAt?: { readonly step: string; readonly when: "before" | "after" }) => {
  let reached!: () => void;
  const atStop = new Promise<void>((resolve) => (reached = resolve));
  const hold = (when: "before" | "after") => (name: string) =>
    stopAt?.step === name && stopAt.when === when ? Effect.andThen(Effect.sync(reached), Effect.never) : Effect.void;
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(Toy.toLayer(body), workflowRuns([Toy as never])).pipe(
      Layer.provide(Layer.succeed(StepHooks, { before: hold("before"), after: hold("after") })),
      Layer.provideMerge(testWorkflowEngine(databaseUrl)),
    ),
  );
  const run = runtime.runPromise;
  /** Does something to the run with this id through the admin's service. */
  const runs = <A>(use: (runs: WorkflowRuns["Service"], executionId: string) => Effect.Effect<A, unknown>, id: string) =>
    run(
      Effect.gen(function* () {
        return yield* use(yield* WorkflowRuns, yield* Toy.executionId({ id }));
      }),
    );
  return {
    start: (id: string) => run(Toy.execute({ id }, { discard: true })),
    /** The run's answer once it has one: the engine goes on by itself, this only waits. */
    result: (id: string) => run(Toy.execute({ id })),
    status: (id: string) => runs((service, execution) => service.get("Toy", execution), id),
    runs,
    atStop,
    stop: () => runtime.dispose(),
  };
};

const fresh = () => ({ databaseUrl: freshDatabase().url, counts: { ran: [], finalized: [] } as Counts });

const twoSteps =
  (counts: Counts): Body =>
  () =>
    Effect.gen(function* () {
      const a = yield* noting(counts, "a");
      const b = yield* noting(counts, "b");
      return `${a},${b}`;
    });

describe("the engine, hosted by this process on Postgres", () => {
  it("runs a workflow to its end and keeps the answer: asking again runs nothing", async () => {
    const { databaseUrl, counts } = fresh();
    const first = server(databaseUrl, twoSteps(counts));
    expect(await first.result("one")).toBe("a,b");
    expect(await first.result("one")).toBe("a,b");
    await first.stop();
    // Also for a server that starts later.
    const second = server(databaseUrl, twoSteps(counts));
    expect(await second.result("one")).toBe("a,b");
    await second.stop();
    expect(counts.ran).toEqual(["a", "b"]);
  });

  it("can be read with the query docs/RUNNING.md gives for psql", async () => {
    const { databaseUrl, counts } = fresh();
    let broken = true;
    const only = server(databaseUrl, () => noting(counts, "a", { fail: () => broken }));
    await only.start("doc");
    await vi.waitFor(async () => expect(await only.status("doc")).toMatchObject({ status: "failed" }));
    const documented = readFileSync(new URL("../../../docs/RUNNING.md", import.meta.url), "utf8");
    const query = documented.slice(documented.indexOf("```sql") + 6).split(";")[0]!;
    const rows = await queryRows<{ workflow: string; subject: string; status: string; last_step: string; started_at: Date }>(databaseUrl, query);
    const row = rows.find((candidate) => candidate.subject === '{"id":"doc"}')!;
    expect(row).toMatchObject({ workflow: "Toy", status: "failed", last_step: "a" });
    expect(Math.abs(row.started_at.getTime() - Date.now())).toBeLessThan(60_000);
    broken = false;
    await only.stop();
  });

  it("is one run however many times, and from however many places at once, it is started", async () => {
    const { databaseUrl, counts } = fresh();
    const first = server(databaseUrl, twoSteps(counts));
    const second = server(databaseUrl, twoSteps(counts));
    await Promise.all([first.start("same"), first.start("same"), second.start("same"), second.start("same")]);
    expect(await first.result("same")).toBe("a,b");
    expect(await second.result("same")).toBe("a,b");
    await Promise.all([first.stop(), second.stop()]);
    expect(counts.ran).toEqual(["a", "b"]);
    const runs = await queryRows(databaseUrl, `select 1 from ${ENGINE_TABLE_PREFIX}_messages where tag = 'run' and entity_type = 'Workflow/Toy'`);
    expect(runs).toHaveLength(1);
  });

  it.each([{ when: "before" as const }, { when: "after" as const }])("goes on after the server dies $when a step's work: finished steps are not repeated, the unfinished one is", async ({ when }) => {
    const { databaseUrl, counts } = fresh();
    const dying = server(databaseUrl, twoSteps(counts), { step: "b", when });
    await dying.start("r");
    await dying.atStop;
    await dying.stop();
    expect(counts.ran).toEqual(when === "before" ? ["a"] : ["a", "b"]);

    // Nobody starts it again: the engine finds the run in its tables.
    const next = server(databaseUrl, twoSteps(counts));
    expect(await next.result("r")).toBe("a,b");
    await next.stop();
    // `a` had finished and its answer was stored. `b` had no stored answer, so it ran (again).
    expect(counts.ran).toEqual(when === "before" ? ["a", "b"] : ["a", "b", "b"]);
  });

  it("waits through a restart: a timer set before the server died still goes off, once", async () => {
    const { databaseUrl, counts } = fresh();
    const sleepy =
      (): Body =>
      () =>
        Effect.gen(function* () {
          yield* noting(counts, "a");
          // Past the threshold, so the timer is a row in the database and not a sleep in memory.
          yield* DurableClock.sleep({ name: "pause", duration: "1500 millis", inMemoryThreshold: 0 });
          return yield* noting(counts, "b");
        });
    const first = server(databaseUrl, sleepy());
    await first.start("s");
    await vi.waitFor(() => expect(counts.ran).toEqual(["a"]));
    await vi.waitFor(async () => expect(await first.status("s")).toMatchObject({ status: "waiting" }));
    await first.stop();

    const second = server(databaseUrl, sleepy());
    expect(await second.result("s")).toBe("b");
    await second.stop();
    expect(counts.ran).toEqual(["a", "b"]);
  });

  it("parks a run whose step fails, with a reason that holds no signature; continuing it runs that step again", async () => {
    const { databaseUrl, counts } = fresh();
    let broken = true;
    const flaky: Body = () =>
      Effect.gen(function* () {
        const a = yield* noting(counts, "a");
        const b = yield* noting(counts, "b", { fail: () => broken });
        return `${a},${b}`;
      });
    const first = server(databaseUrl, flaky);
    await first.start("f");
    await vi.waitFor(async () => expect(await first.status("f")).toMatchObject({ status: "failed", lastStep: "b" }));
    const failed = (await first.status("f"))!;
    expect(failed.detail).toMatch(/^b: could not b via/);
    expect(failed.detail).not.toMatch(/secret/);
    expect(JSON.stringify(await queryRows(databaseUrl, `select payload from ${ENGINE_TABLE_PREFIX}_replies`))).not.toMatch(/secret/);
    // Parked means parked: starting it again, or a restart of the server, does not run it.
    await first.start("f");
    await first.stop();
    const second = server(databaseUrl, flaky);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(counts.ran).toEqual(["a", "b"]);

    broken = false;
    await second.runs((runs, execution) => runs.resume("Toy", execution), "f");
    expect(await second.result("f")).toBe("a,b");
    await second.stop();
    expect(counts.ran).toEqual(["a", "b", "b"]);
  });

  it("ends an abandoned run where it is, runs its tidying once, and can restart it from the top", async () => {
    const { databaseUrl, counts } = fresh();
    let broken = true;
    const tidy: Body = ({ id }) =>
      Effect.gen(function* () {
        yield* Workflow.addFinalizer((exit) => Effect.sync(() => void (exit._tag === "Failure" && counts.finalized.push(id))));
        yield* noting(counts, "a");
        return yield* noting(counts, "b", { fail: () => broken });
      });
    const only = server(databaseUrl, tidy);
    await only.start("x");
    await vi.waitFor(async () => expect(await only.status("x")).toMatchObject({ status: "failed" }));
    expect(await only.runs((runs, execution) => runs.abandon("Toy", execution), "x")).toMatchObject({ status: "abandoned" });
    expect(counts.finalized).toEqual(["x"]);
    // Abandoning ran no step, and an abandoned run cannot be continued.
    expect(counts.ran).toEqual(["a", "b"]);
    await expect(only.runs((runs, execution) => runs.resume("Toy", execution), "x")).rejects.toThrow(/only a failed or waiting run can be continued/);

    // A restart is a new run for the same thing, with nothing stored: it starts from the top.
    broken = false;
    const restarted = await only.runs((runs, execution) => runs.restart("Toy", execution), "x");
    expect(restarted).toMatchObject({ subject: JSON.stringify({ id: "x", attempt: 1 }) });
    await vi.waitFor(async () =>
      expect(await only.runs((runs) => runs.get("Toy", restarted.executionId), "x")).toMatchObject({ status: "done", detail: "b" }),
    );
    // The old run is still there, as what it was.
    expect(await only.status("x")).toMatchObject({ status: "abandoned" });
    await only.stop();
    expect(counts.ran).toEqual(["a", "b", "a", "b"]);
    expect(counts.finalized).toEqual(["x"]);
  });

  it("abandons a parked run when it is restarted, so it does not stay in the list as failed", async () => {
    const { databaseUrl, counts } = fresh();
    let broken = true;
    const flaky: Body = () => noting(counts, "a", { fail: () => broken });
    const only = server(databaseUrl, flaky);
    await only.start("p");
    await vi.waitFor(async () => expect(await only.status("p")).toMatchObject({ status: "failed" }));
    broken = false;
    const restarted = await only.runs((runs, execution) => runs.restart("Toy", execution), "p");
    await vi.waitFor(async () =>
      expect(await only.runs((runs) => runs.get("Toy", restarted.executionId), "p")).toMatchObject({ status: "done" }),
    );
    expect(await only.status("p")).toMatchObject({ status: "abandoned" });
    // A running or waiting run is not restarted from under itself.
    await expect(only.runs((runs) => runs.restart("Toy", "no-such-run"), "p")).rejects.toThrow(/there is no such run/);
    await only.stop();
    expect(counts.ran).toEqual(["a", "a"]);
  });
});

describe("a workflow whose code changes while a run is waiting", () => {
  /** Server one runs the old code and dies in step `b`; server two has the new code. */
  const changeTo = async (newBody: (counts: Counts) => Body) => {
    const { databaseUrl, counts } = fresh();
    const old = server(databaseUrl, twoSteps(counts), { step: "b", when: "before" });
    await old.start("v");
    await old.atStop;
    await old.stop();
    const next = server(databaseUrl, newBody(counts));
    return { counts, next };
  };

  it("replays the new code from the top: steps it still has by name get their stored answers, new steps run", async () => {
    const { counts, next } = await changeTo((counts) => () =>
      Effect.gen(function* () {
        const a = yield* noting(counts, "a");
        const added = yield* noting(counts, "added");
        const b = yield* noting(counts, "b");
        return `${a},${added},${b}`;
      }));
    expect(await next.result("v")).toBe("a,added,b");
    await next.stop();
    // `a` ran under the old code only.
    expect(counts.ran).toEqual(["a", "added", "b"]);
  });

  it("runs a renamed step again: the name is how a stored answer is found", async () => {
    const { counts, next } = await changeTo((counts) => () =>
      Effect.gen(function* () {
        const a = yield* noting(counts, "a-renamed");
        return `${a},${yield* noting(counts, "b")}`;
      }));
    expect(await next.result("v")).toBe("a-renamed,b");
    await next.stop();
    expect(counts.ran).toEqual(["a", "a-renamed", "b"]);
  });

  it("stops the run, visibly, when a step's stored answer no longer fits what the new code expects", async () => {
    const { counts, next } = await changeTo((counts) => () =>
      Effect.gen(function* () {
        // The old code stored a string under this name; the new code says it is a number.
        const a = yield* step({ name: "a", success: Schema.Number, execute: Effect.sync(() => (counts.ran.push("a (new)"), 1)) });
        return `${a},${yield* noting(counts, "b")}`;
      }));
    await vi.waitFor(async () => expect((await next.status("v"))?.status).toMatch(/failed/));
    await next.stop();
    // Neither the changed step nor anything after it ran on the stale answer.
    expect(counts.ran).toEqual(["a"]);
  });
});

describe("what a failed step keeps of its error", () => {
  it("is one line, with the kind of error, no link signatures and no more than 300 characters", () => {
    expect(safeReason(Cause.fail(new StepFailed({ step: "x", message: "storage was away" })))).toBe("StepFailed: storage was away");
    expect(safeReason(Cause.fail(new Error("GET https://b.example/k?X-Amz-Signature=abc&X-Amz-Credential=def failed\nat line 2")))).not.toMatch(
      /abc|def|\n/,
    );
    expect(safeReason(Cause.die("x".repeat(1000))).length).toBeLessThanOrEqual(300);
    expect(safeReason(Cause.fail({ _tag: "CannotRender", reason: "the clip was not found" }))).toBe("CannotRender: the clip was not found");
  });
});
