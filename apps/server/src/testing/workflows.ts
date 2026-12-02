/**
 * The workflow engine for tests: the real one, on a test database, with its
 * waits cut short. Building the layer is a server starting; closing it is the
 * server stopping (a step in the middle of its work is interrupted, and has
 * stored nothing, as when the process dies). A second layer over the same
 * database is the server starting again.
 */
import * as PgClient from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import pg from "pg";
import { ENGINE_TABLE_PREFIX, workflowEngine, type WorkflowEngineOptions } from "../workflows/engine.ts";
import { RunActionRefused, WorkflowRuns } from "../workflows/runs.ts";
import { WorkflowTriggers } from "../workflows/triggers.ts";

/**
 * `maxConnections` keeps a test file with many servers within the one test
 * Postgres's hundred connections, which every file running at once shares.
 */
export const testPostgres = (url: string, options: { readonly maxConnections?: number } = {}) =>
  PgClient.layer({
    url: Redacted.make(url),
    ...(options.maxConnections === undefined ? {} : { maxConnections: options.maxConnections }),
  });

export const testWorkflowEngine = (url: string, options: WorkflowEngineOptions = {}) =>
  workflowEngine({ pollInterval: "100 millis", shutdownGrace: "50 millis", ...options }).pipe(
    Layer.provideMerge(testPostgres(url)),
  );

/** Everything the engine has stored, as one text: what a test searches for things that must never be stored. */
export const everythingStored = async (url: string): Promise<string> => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const messages = await client.query(`select payload, headers from ${ENGINE_TABLE_PREFIX}_messages`);
    const replies = await client.query(`select payload from ${ENGINE_TABLE_PREFIX}_replies`);
    return JSON.stringify([messages.rows, replies.rows]);
  } finally {
    await client.end();
  }
};

/** Runs one SQL statement against the test database and returns its rows. */
export const queryRows = async <Row = Record<string, unknown>>(url: string, text: string, values: ReadonlyArray<unknown> = []) => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(text, values as Array<unknown>)).rows as Array<Row>;
  } finally {
    await client.end();
  }
};

const noSuchRun = () => Effect.fail(new RunActionRefused({ message: "there is no such run" }));

/** The admin's view of durable work for a server that runs none: for tests of everything else. */
export const noWorkflows = Layer.mergeAll(
  Layer.succeed(WorkflowRuns, {
    list: () => Effect.succeed([]),
    get: () => Effect.succeed(undefined),
    resume: noSuchRun,
    abandon: noSuchRun,
    restart: noSuchRun,
    start: noSuchRun,
  }),
  Layer.succeed(WorkflowTriggers, { status: Effect.succeed([]), catchUp: Effect.void }),
);
