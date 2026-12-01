/**
 * The Effect Cluster: Postgres on the app server and two runner pools, each
 * pinned to its server.
 *
 * Alchemy's own `ClusterDocker.Database` and `ClusterDocker.SwarmPool` cannot
 * be placed on a node, take no Docker context (the pool), and build an image
 * that only exists on the manager. These are the same two things rebuilt on
 * the provider's pool machinery with those three gaps closed. See
 * docs/DECISIONS.md (D9).
 */
import * as Docker from "@alchemy.run/docker";
import { clusterShardGroups, Database as ClusterDatabase } from "@alchemy.run/effect-cluster/Database";
// The provider's package.json blocks `internal/*`, so these two come in by
// file path. They are tied to the exact pinned version of the provider.
import { GATEWAY_PORT } from "../../node_modules/@alchemy.run/effect-cluster/lib/internal/Gateway.js";
import { makePoolLayer } from "../../node_modules/@alchemy.run/effect-cluster/lib/internal/PoolHost.js";
import * as Output from "alchemy/Output";
import { Random } from "alchemy/Random";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { Hosts, HostsLive, REGISTRY } from "../Hosts.ts";

const DB_ALIAS = "cluster-db";

/** Postgres for the cluster (and later the event log), on the app server's disk. */
export const Database = Layer.effect(
  ClusterDatabase,
  Effect.gen(function* () {
    // Runners read their database from their own environment.
    if (globalThis.__ALCHEMY_RUNTIME__) {
      return { url: Redacted.make(""), shardGroups: undefined as never };
    }
    const hosts = yield* Hosts;
    const password = yield* Random("ClusterPassword", { bytes: 24 });
    const network = yield* Docker.Network("ClusterNetwork", {
      context: hosts.swarm,
      name: `${hosts.prefix}-cluster`,
      driver: "overlay",
      // Plain containers (Caddy) join it too, not only swarm services.
      attachable: true,
    });
    const data = yield* Docker.Volume("ClusterData", { context: hosts.app.context });
    const db = yield* Docker.Service("ClusterPostgres", {
      context: hosts.swarm,
      name: `${hosts.prefix}-postgres`,
      image: "postgres:17-alpine",
      environment: { POSTGRES_PASSWORD: password.text, POSTGRES_DB: "cluster" },
      volumes: [{ hostPath: data.name, containerPath: "/var/lib/postgresql/data" }],
      networks: [{ name: network.name, aliases: [DB_ALIAS] }],
      // The volume is on the app server, so the database must never move.
      constraints: hosts.app.constraints as unknown as string[],
      replicas: 1,
    });
    return {
      // Ordered after the service: runners connect once it exists.
      url: Output.all(db.name, password.text).pipe(
        Output.map(([, text]) =>
          Redacted.make(
            `postgres://postgres:${encodeURIComponent(Redacted.value(text))}@${DB_ALIAS}:5432/cluster`,
          ),
        ),
      ),
      network: { kind: "docker" as const, name: network.name },
      shardGroups: yield* clusterShardGroups("Cluster"),
    };
  }),
).pipe(Layer.provide(HostsLive));

/** A pool of runners as a swarm service pinned to one server. */
const pinnedPool = (id: string, server: "app" | "media") =>
  makePoolLayer({
    label: "PinnedPool",
    id,
    settings: {},
    expected: "the cluster's overlay network",
    network: (database) => (database.network?.kind === "docker" ? database.network : undefined),
    // Callers on the swarm reach the gateway by the service's name.
    gateway: (name) => Effect.succeed({ url: `http://${name}:${GATEWAY_PORT}` }),
    nodes: ({ network, name, program, environment }) =>
      Effect.gen(function* () {
        const hosts = yield* Hosts;
        const target = server === "app" ? hosts.app : hosts.media;
        // Built on the app server and pushed to the swarm's registry, so
        // either server can run it. Tagged with the program's hash.
        const image = yield* Docker.Image(`${id}RunnerImage`, {
          context: hosts.app.context,
          // The name carries the registry address: that is what `docker push` goes by.
          name: `${REGISTRY}/${hosts.prefix}-${id.toLowerCase()}`,
          build: { context: program.pipe(Output.map((p) => p.dir)) as unknown as string },
          tag: program.pipe(Output.map((p) => p.hash)) as unknown as string,
          registry: {
            server: hosts.registry as unknown as string,
            username: "unused",
            password: Redacted.make("unused"),
          },
        });
        yield* Docker.Service(`${id}Pool`, {
          context: hosts.swarm,
          name,
          image: image.imageRef,
          // While the media server is off its pool stays declared, with no runners.
          replicas: target ? 1 : 0,
          constraints: (target?.constraints ?? [`node.labels.role==${server}`]) as unknown as string[],
          networks: [{ name: network.name }],
          environment: environment.pipe(
            Output.map((env) => ({
              ...env,
              // Each runner finds its own address among the service's tasks.
              CLUSTER_PEERS: `tasks.${name}`,
              SWARM_NODE: "{{.Node.Hostname}}",
            })),
          ) as unknown as Record<string, string>,
        });
      }),
  }).pipe(Layer.provide(Database), Layer.provide(HostsLive));

/** App runners: API-side entities, projections and light workflows. On the app server. */
export const AppPool = pinnedPool("App", "app");

/** Vision runners: detector and heavy workflows. On the media server, when it exists. */
export const VisionPool = pinnedPool("Vision", "media");
