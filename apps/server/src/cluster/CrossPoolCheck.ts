/**
 * Phase 1 spike: a trivial workflow on the app pool that calls the Probe
 * entity on the vision pool and reports both ends.
 */
import * as Cluster from "@alchemy.run/effect-cluster";
import * as Schema from "effect/Schema";
import { Whereabouts } from "./Probe.ts";

export const CrossPoolResult = Schema.Struct({
  /** Where the workflow ran. */
  workflow: Whereabouts,
  /** Where the entity it called ran. */
  entity: Whereabouts,
});
export type CrossPoolResult = typeof CrossPoolResult.Type;

export class CrossPoolCheck extends Cluster.Workflow<CrossPoolCheck>()("CrossPoolCheck", {
  payload: { requestId: Schema.String },
  success: CrossPoolResult,
  // The same request id is the same run: a retry never calls the entity twice.
  idempotencyKey: ({ requestId }) => requestId,
}) {}
