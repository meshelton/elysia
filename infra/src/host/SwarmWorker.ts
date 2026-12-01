import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { changed } from "../digitalocean/common.ts";
import type { Providers } from "./Providers.ts";
import { ssh } from "./Ssh.ts";

export interface SwarmWorkerProps {
  /** Public address of a swarm manager, reached over SSH. */
  managerHost: string;
  /** Address workers use to reach the manager, e.g. its private address. */
  managerAddr: string;
  /** Public address of the server that joins, reached over SSH. */
  workerHost: string;
  /** Address the worker advertises to the swarm, e.g. its private address. */
  workerAddr: string;
  user?: string;
  /** The manager's swarm id. A new swarm means joining again. */
  swarmId: string;
}

export interface SwarmWorkerAttributes {
  nodeId: string;
  managerHost: string;
  workerHost: string;
  user: string;
}

/**
 * Joins a server to a Docker swarm as a worker. Alchemy's Docker provider
 * creates a swarm but has no resource for adding nodes to it.
 *
 * Destroying it makes the worker leave and removes its node from the manager,
 * so a server that comes and goes leaves no dead nodes behind.
 */
export type SwarmWorker = Resource<"Host.SwarmWorker", SwarmWorkerProps, SwarmWorkerAttributes, never, Providers>;
export const SwarmWorker = Resource<SwarmWorker>("Host.SwarmWorker");

export const SwarmWorkerProvider = () =>
  Provider.succeed(
    SwarmWorker,
    SwarmWorker.Provider.of({
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, olds }) {
        const next = news as SwarmWorkerProps;
        if (
          changed(next.workerHost, olds.workerHost) ||
          changed(next.managerHost, olds.managerHost) ||
          changed(next.swarmId, olds.swarmId)
        ) {
          return { action: "replace" } as const;
        }
        return { action: "noop" } as const;
      }),
      reconcile: Effect.fn(function* ({ news }) {
        const user = news.user ?? "root";
        const manager = { user, host: news.managerHost };
        const worker = { user, host: news.workerHost };
        const state = yield* ssh(worker, "docker info --format '{{.Swarm.LocalNodeState}}'");
        if (state !== "active") {
          const token = yield* ssh(manager, "docker swarm join-token -q worker");
          yield* ssh(
            worker,
            `docker swarm join --token ${token} --advertise-addr ${news.workerAddr} ${news.managerAddr}:2377`,
          );
        }
        const nodeId = yield* ssh(worker, "docker info --format '{{.Swarm.NodeID}}'");
        return { nodeId, managerHost: news.managerHost, workerHost: news.workerHost, user };
      }),
      delete: Effect.fn(function* ({ output }) {
        // The worker may already be gone; the manager-side removal is what matters.
        yield* ssh({ user: output.user, host: output.workerHost }, "docker swarm leave").pipe(Effect.ignore);
        yield* ssh(
          { user: output.user, host: output.managerHost },
          `docker node rm --force ${output.nodeId} 2>&1 || true`,
        ).pipe(Effect.ignore);
      }),
    }),
  );
