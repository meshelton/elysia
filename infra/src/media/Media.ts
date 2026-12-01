/**
 * LiveKit on the media server: server, Egress, Ingress, Redis and Caddy, as
 * plain containers on the host network. Declared only while the media server
 * exists.
 *
 * Host networking is what LiveKit's own deployment uses: WebRTC needs the
 * real UDP ports, and Ingress requires it for WHIP. Redis and the API port
 * are kept off the internet by the cloud firewall.
 */
import * as Docker from "@alchemy.run/docker";
import * as Output from "alchemy/Output";
import { Random } from "alchemy/Random";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type { HostsShape, Server } from "../Hosts.ts";
import {
  appCaddyfile,
  CADDY_COMMAND,
  egressConfig,
  IMAGES,
  ingressConfig,
  livekitConfig,
  mediaCaddyfile,
  PORTS,
  type LiveKitKeys,
} from "./config.ts";

/** Where LiveKit posts its webhooks on the API. */
export const WEBHOOK_PATH = "/webhooks/livekit";

/** The LiveKit API key and secret, generated once and kept in the stack's state. */
export const liveKitKeys = Effect.gen(function* () {
  const key = yield* Random("LiveKitApiKey", { bytes: 6 });
  const secret = yield* Random("LiveKitApiSecret", { bytes: 32 });
  return Output.all(key.text, secret.text).pipe(
    Output.map(
      ([k, s]): LiveKitKeys => ({ apiKey: `API${Redacted.value(k)}`, apiSecret: Redacted.value(s) }),
    ),
  );
});

const secretJson = <A>(keys: Output.Output<LiveKitKeys>, build: (keys: LiveKitKeys) => A) =>
  keys.pipe(Output.map((k) => Redacted.make(JSON.stringify(build(k))))) as unknown as Redacted.Redacted<string>;

export const deployMedia = Effect.fn(function* (
  hosts: HostsShape,
  media: Server,
  keys: Output.Output<LiveKitKeys>,
) {
  // No start ordering is declared: each container restarts until Redis and
  // LiveKit answer, which takes a few seconds on a fresh server.
  const base = {
    context: media.context,
    networkMode: "host",
    restart: "unless-stopped" as const,
    start: true,
  };

  yield* Docker.Container("Redis", {
    ...base,
    name: `${hosts.prefix}-redis`,
    image: IMAGES.redis,
    // Nothing in Redis needs to survive a restart, and only this host uses it.
    command: ["redis-server", "--bind", "127.0.0.1", "--port", String(PORTS.redis), "--save", ""],
  });

  const livekit = yield* Docker.Container("LiveKit", {
    ...base,
    name: `${hosts.prefix}-livekit`,
    image: IMAGES.livekit,
    environment: {
      LIVEKIT_CONFIG: secretJson(keys, (k) =>
        livekitConfig(k, media.hostname, `https://${hosts.app.hostname}${WEBHOOK_PATH}`),
      ),
    },
  });

  const egress = yield* Docker.Container("Egress", {
    ...base,
    name: `${hosts.prefix}-egress`,
    image: IMAGES.egress,
    // Egress's Chrome (room composite) needs it; track egress does not use Chrome.
    capAdd: ["SYS_ADMIN"],
    environment: {
      EGRESS_CONFIG_BODY: secretJson(keys, egressConfig),
    },
  });

  const ingress = yield* Docker.Container("Ingress", {
    ...base,
    name: `${hosts.prefix}-ingress`,
    image: IMAGES.ingress,
    environment: {
      INGRESS_CONFIG_BODY: secretJson(keys, ingressConfig),
    },
  });

  const caddyData = yield* Docker.Volume("MediaCaddyData", { context: media.context });
  const caddy = yield* Docker.Container("MediaCaddy", {
    ...base,
    name: `${hosts.prefix}-media-caddy`,
    image: IMAGES.caddy,
    command: CADDY_COMMAND,
    environment: { CADDYFILE: mediaCaddyfile(media.hostname) },
    volumes: [{ hostPath: caddyData.name as unknown as string, containerPath: "/data" }],
  });

  return { keys, livekit, egress, ingress, caddy, url: `wss://${media.hostname}` };
});

/** Caddy on the app server, on the cluster's network so it can reach the API by name. */
export const deployAppCaddy = Effect.fn(function* (hosts: HostsShape, network: string, upstream: string) {
  const data = yield* Docker.Volume("AppCaddyData", { context: hosts.app.context });
  return yield* Docker.Container("AppCaddy", {
    context: hosts.app.context,
    name: `${hosts.prefix}-app-caddy`,
    image: IMAGES.caddy,
    command: CADDY_COMMAND,
    environment: { CADDYFILE: appCaddyfile(hosts.app.hostname, upstream) },
    volumes: [{ hostPath: data.name as unknown as string, containerPath: "/data" }],
    networks: [{ name: network }],
    ports: [
      { external: 80, internal: 80 },
      { external: 443, internal: 443 },
    ],
    restart: "unless-stopped",
    start: true,
  });
});
