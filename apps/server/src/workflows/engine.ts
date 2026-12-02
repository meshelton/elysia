/**
 * The workflow engine: Effect's own (`effect/workflow`), run inside this
 * process and kept in Postgres (DECISIONS.md D39).
 *
 * Effect 4.1.7 has two engines: one in memory (`WorkflowEngine.layerMemory`,
 * nothing survives a restart) and `ClusterWorkflowEngine`, which keeps every
 * run, activity result, timer and signal as a row in SQL. The durable one
 * needs a cluster, and a cluster can be a single process: this file builds
 * the same thing as `effect/cluster/SingleRunner`, with two differences.
 *
 * - **Its own tables.** Everything is named `workflow_engine_*`. The stack's
 *   database also holds the phase 1 cluster's `cluster_*` tables, and two
 *   clusters sharing tables would try to run each other's work.
 * - **Settings from code**, not from `SHARD_*` environment variables.
 *
 * No port is opened and no second process is needed: runner-to-runner
 * messaging and health checks are the no-op kinds, because there is one
 * runner. The storage layers create and migrate their own tables as they
 * start (`workflow_engine_migrations`, `workflow_engine_runner_migrations`).
 *
 * If a second copy of the server runs against the same database (a deploy
 * that starts the new one before the old one is gone), only one of them runs
 * workflows at a time: each shard is held with a Postgres advisory lock, which
 * the database releases the moment its holder's connection goes.
 */
import * as ClusterWorkflowEngine from "effect/cluster/ClusterWorkflowEngine";
import type { MessageStorage } from "effect/cluster/MessageStorage";
import * as RunnerHealth from "effect/cluster/RunnerHealth";
import * as Runners from "effect/cluster/Runners";
import * as Sharding from "effect/cluster/Sharding";
import * as ShardingConfig from "effect/cluster/ShardingConfig";
import * as SqlMessageStorage from "effect/cluster/SqlMessageStorage";
import * as SqlRunnerStorage from "effect/cluster/SqlRunnerStorage";
import * as Digest from "effect/crypto/Digest";
import type * as Duration from "effect/Duration";
import * as Layer from "effect/Layer";
import type { SqlClient } from "effect/sql/SqlClient";
import type { WorkflowEngine } from "effect/workflow/WorkflowEngine";

/** Every table the engine owns starts with this. */
export const ENGINE_TABLE_PREFIX = "workflow_engine";

export interface WorkflowEngineOptions {
  /**
   * How often the engine looks in its tables for work that became due while
   * nobody told it: a timer that ran out, or a run left by a process that
   * died. Work started in this process does not wait for it. Default 5 seconds.
   */
  readonly pollInterval?: Duration.Input;
  /**
   * On shutdown, how long a step that is in the middle of its work is given
   * to finish before it is interrupted (it then runs again at the next
   * start). Default 5 seconds, inside Docker's 10-second stop.
   */
  readonly shutdownGrace?: Duration.Input;
}

/** The engine and the cluster parts it stands on, given a database. */
export const workflowEngine = (
  options: WorkflowEngineOptions = {},
): Layer.Layer<WorkflowEngine | Sharding.Sharding | MessageStorage, never, SqlClient> => {
  const tables = { prefix: ENGINE_TABLE_PREFIX };
  const cluster = Sharding.layer.pipe(
    Layer.provideMerge(Runners.layerNoop),
    Layer.provideMerge(SqlMessageStorage.layerWith(tables)),
    Layer.provide([Layer.orDie(SqlRunnerStorage.layerWith(tables)), RunnerHealth.layerNoop]),
    Layer.provide(
      ShardingConfig.layer({
        entityMessagePollInterval: options.pollInterval ?? "5 seconds",
        entityTerminationTimeout: options.shutdownGrace ?? "5 seconds",
      }),
    ),
    Layer.provide(Digest.layerWebCrypto),
  );
  return ClusterWorkflowEngine.layer.pipe(Layer.provideMerge(cluster));
};

/** The engine with its defaults. */
export const WorkflowEngineLive = workflowEngine();
