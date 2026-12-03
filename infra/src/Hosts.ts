/**
 * The servers: two Droplets on one VPC, their firewalls and DNS names, a
 * Docker context for each, and one swarm across both.
 *
 * The app server is always there. The media server exists only while
 * `settings.media` is on (docs/DECISIONS.md, D6).
 */
import * as Docker from "@alchemy.run/docker";
import * as Output from "alchemy/Output";
import { Stack } from "alchemy/Stack";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { cloudInit, fromImageCloudInit, mediaImageCloudInit } from "./cloudInit.ts";
import * as DO from "./digitalocean/index.ts";
import { inboundRules } from "./firewallRules.ts";
import { IMAGES } from "./media/config.ts";
import * as Host from "./host/index.ts";
import { settings, type Settings } from "./settings.ts";

export interface Server {
  /** Docker context that reaches this server's engine over SSH. */
  readonly context: Docker.Context;
  readonly publicIp: Output.Output<string>;
  readonly privateIp: Output.Output<string>;
  /** Placement constraints that pin a swarm service to this server. */
  readonly constraints: Output.Output<string[]>;
  /** The server's public name, e.g. `live.example.com`. */
  readonly hostname: string;
}

export interface HostsShape {
  readonly settings: Settings;
  /** Prefix of every physical name, e.g. `sc2-dev`. */
  readonly prefix: string;
  readonly app: Server;
  /** The swarm, managed from the app server. Pass it as a service's `context`. */
  readonly swarm: Docker.Swarm;
  /** Undefined while the media server is off. */
  readonly media: Server | undefined;
  /**
   * Address of the swarm's private image registry, the same on every node
   * (`127.0.0.1:5000`). Images built on the app server are pushed here so the
   * media server can pull them.
   */
  readonly registry: Output.Output<string>;
}

export class Hosts extends Context.Service<Hosts, HostsShape>()("SmashClips.Hosts") {}

const REGISTRY_PORT = 5000;
/** The registry as every node addresses it. */
export const REGISTRY = `127.0.0.1:${REGISTRY_PORT}`;

const sshEndpoint = (host: Output.Output<string>) =>
  host.pipe(Output.map((ip) => `host=ssh://root@${ip}`)) as unknown as string;

export const HostsLive = Layer.effect(
  Hosts,
  Effect.gen(function* () {
    // Runners import this module but never deploy: there is nothing to declare.
    if (globalThis.__ALCHEMY_RUNTIME__) return undefined as never;

    const config = settings();
    const stack = yield* Stack;
    // Stage names like `live_sam` are not valid in hostnames.
    const prefix = `sc2-${stack.stage.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`;

    const key = yield* DO.SshKey("DeployKey", {
      name: `${prefix}-deploy`,
      publicKey: readFileSync(config.sshPublicKeyPath, "utf8").trim(),
    });
    const vpc = yield* DO.Vpc("Vpc", {
      name: `${prefix}-vpc`,
      region: config.region,
      description: "Smash Clips 2.0",
    });

    const server = Effect.fn(function* (
      id: "App" | "Media",
      role: "app" | "media",
      size: string,
      host: string,
      /** A prebuilt image to start from, and the first-boot setup that goes with it. */
      from?: { image: Output.Output<number>; userData: string },
    ) {
      const droplet = yield* DO.Droplet(`${id}Droplet`, {
        name: `${prefix}-${role}`,
        region: config.region,
        size,
        ...(role === "media" ? { fallbackSizes: config.mediaFallbackSizes } : {}),
        image: from ? (from.image as unknown as number) : config.image,
        sshKeyIds: [key.id],
        vpcId: vpc.id,
        ownerTag: prefix,
        userData: from ? from.userData : cloudInit(role),
      });
      yield* DO.Firewall(`${id}Firewall`, {
        name: `${prefix}-${role}`,
        dropletIds: [droplet.id],
        inbound: vpc.ipRange.pipe(
          Output.map((vpcRange) =>
            inboundRules(role, { vpcRange, sshFrom: config.sshFrom, factorio: config.factorio, relay: config.relay }),
          ),
        ),
      });
      yield* DO.DnsRecord(`${id}Dns`, {
        domain: config.domain,
        type: "A",
        name: host,
        data: droplet.publicIp,
      });
      const ready = yield* Host.HostReady(`${id}Ready`, {
        host: droplet.publicIp,
        serverId: droplet.id,
      });
      // The endpoint comes from `ready`, so the context waits for Docker to be installed.
      const context = yield* Docker.Context(`${id}Context`, {
        name: `${prefix}-${role}`,
        docker: sshEndpoint(ready.host),
        description: `Smash Clips ${role} server`,
      });
      return { droplet, ready, context, hostname: `${host}.${config.domain}` };
    });

    const app = yield* server("App", "app", config.appSize, config.appHost);
    const swarm = yield* Docker.Swarm("Swarm", {
      context: app.context,
      advertiseAddr: app.droplet.privateIp as unknown as string,
    });
    const appLabels = yield* Host.NodeLabels("AppLabels", {
      managerHost: app.ready.host,
      nodeId: swarm.nodeId,
      labels: { role: "app" },
    });

    // A registry published on the swarm's routing mesh answers on every
    // node's own localhost, which Docker trusts without TLS. Port 5000 is not
    // in either cloud firewall, so only the two servers can reach it.
    const registryData = yield* Docker.Volume("RegistryData", { context: app.context });
    const registry = yield* Docker.Service("Registry", {
      context: swarm,
      name: `${prefix}-registry`,
      image: "registry:3",
      ports: [{ external: REGISTRY_PORT, internal: 5000 }],
      volumes: [{ hostPath: registryData.name, containerPath: "/var/lib/registry" }],
      constraints: appLabels.constraints as unknown as string[],
      replicas: 1,
    });

    // The media server is created for every game night, so it starts from
    // a snapshot with Docker and LiveKit's images already in it. The
    // snapshot is built once per recipe and outlives the server
    // (docs/DECISIONS.md, D37), which is why it is declared
    // whether or not the media server is on.
    let from: { image: Output.Output<number>; userData: string } | undefined;
    if (config.mediaImage) {
      const recipe = mediaImageCloudInit(Object.values(IMAGES));
      const hash = createHash("sha256").update(`${config.image}\n${recipe}`).digest("hex").slice(0, 10);
      const image = yield* DO.MachineImage("MediaImage", {
        name: `${prefix}-media-${hash}`,
        region: config.region,
        baseImage: config.image,
        buildSize: config.appSize,
        sshKeyIds: [key.id],
        userData: recipe,
        ownerTag: `${prefix}-image-build`,
      });
      from = { image: image.id, userData: fromImageCloudInit() };
    }

    let media: Server | undefined;
    if (config.media) {
      const node = yield* server("Media", "media", config.mediaSize, config.liveHost, from);
      const worker = yield* Host.SwarmWorker("MediaWorker", {
        managerHost: app.ready.host,
        managerAddr: app.droplet.privateIp,
        workerHost: node.ready.host,
        workerAddr: node.droplet.privateIp,
        swarmId: swarm.id,
      });
      const labels = yield* Host.NodeLabels("MediaLabels", {
        managerHost: app.ready.host,
        nodeId: worker.nodeId,
        labels: { role: "media" },
      });
      media = {
        context: node.context,
        publicIp: node.droplet.publicIp,
        privateIp: node.droplet.privateIp,
        constraints: labels.constraints,
        hostname: node.hostname,
      };
    }

    return {
      settings: config,
      prefix,
      app: {
        context: app.context,
        publicIp: app.droplet.publicIp,
        privateIp: app.droplet.privateIp,
        constraints: appLabels.constraints,
        hostname: app.hostname,
      },
      swarm,
      media,
      registry: registry.name.pipe(Output.map(() => REGISTRY)),
    };
  }),
);
