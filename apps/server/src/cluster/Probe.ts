/**
 * Phase 1 spike: a trivial entity that reports where it runs, so a call can
 * be seen crossing from the app pool to the vision pool.
 */
import * as Cluster from "@alchemy.run/effect-cluster";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

export const Whereabouts = Schema.Struct({
  /** The runner's pool, e.g. `sc2-spike-vision`. */
  pool: Schema.String,
  /** The container's hostname. */
  host: Schema.String,
  /** The swarm node the container runs on. */
  node: Schema.String,
});
export type Whereabouts = typeof Whereabouts.Type;

export class Probe extends Cluster.Entity<Probe>()("Probe", [
  Rpc.make("WhereAmI", { success: Whereabouts }),
]) {}

/** Where this process runs, from the environment every runner is given. */
export const whereabouts = (env: Record<string, string | undefined>, hostname: string): Whereabouts => ({
  pool: env.CLUSTER_POOL ?? "unknown",
  host: hostname,
  node: env.SWARM_NODE ?? "unknown",
});
