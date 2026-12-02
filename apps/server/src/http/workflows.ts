/**
 * The admin's endpoints for durable work (`/api/admin/workflows`): the list
 * of runs, and continue, abandon and restart for one of them. Thin: the
 * work is `workflows/runs.ts`.
 */
import { Api } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import type * as Workflow from "effect/workflow/Workflow";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { SessionDetectionWorkflow } from "../detection/SessionDetectionWorkflow.ts";
import { WorkflowRuns, type RunActionRefused, type RunSummary } from "../workflows/runs.ts";
import { WorkflowTriggers } from "../workflows/triggers.ts";
import { answering } from "./errors.ts";

/** An action's answer: the run as it now is, or why it was not done. */
const acted = (action: Effect.Effect<RunSummary, RunActionRefused>) =>
  action.pipe(
    Effect.map((run) => ({ ok: true, run })),
    Effect.catchTag("RunActionRefused", (refused) => Effect.succeed({ ok: false, message: refused.message })),
  );

export const WorkflowsLive = HttpApiBuilder.group(Api, "workflows", (handlers) =>
  Effect.gen(function* () {
    const runs = yield* WorkflowRuns;
    const triggers = yield* WorkflowTriggers;
    return handlers
      .handle("overview", () =>
        Effect.gen(function* () {
          return { runs: yield* runs.list({ limit: 200 }), triggers: yield* triggers.status };
        }).pipe(answering("workflows.overview", "none")),
      )
      .handle("resume", ({ params }) =>
        acted(runs.resume(params.workflow, params.executionId)).pipe(answering("workflows.resume", "none")),
      )
      .handle("abandon", ({ params }) =>
        acted(runs.abandon(params.workflow, params.executionId)).pipe(answering("workflows.abandon", "none")),
      )
      .handle("restart", ({ params }) =>
        acted(runs.restart(params.workflow, params.executionId)).pipe(answering("workflows.restart", "none")),
      )
      .handle("detect", ({ params, payload }) =>
        acted(runs.start(SessionDetectionWorkflow as unknown as Workflow.AnyWithProps, { sessionId: params.sessionId, ...(payload.moduleId === undefined ? {} : { moduleId: payload.moduleId }) })).pipe(
          answering("workflows.detect", "none"),
        ),
      );
  }),
);
