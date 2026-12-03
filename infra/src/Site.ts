/**
 * The site on the app server: the API server as a swarm service, and Caddy
 * serving the built web app, passing `/api` to the API and terminating HTTPS.
 *
 * Both images are built on the app server from the repository's Dockerfiles
 * and never pushed, so both run only there.
 */
import * as Docker from "@alchemy.run/docker";
import type { DatabaseShape } from "@alchemy.run/effect-cluster/Database";
import * as Output from "alchemy/Output";
import { Random } from "alchemy/Random";
import * as Effect from "effect/Effect";
import { fileURLToPath } from "node:url";
import * as Redacted from "effect/Redacted";
import type { HostsShape, Server } from "./Hosts.ts";
import { appCaddyfile, CADDY_COMMAND, PORTS, type LiveKitKeys } from "./media/config.ts";
import type { RecordingsShape } from "./Recordings.ts";
import type { RelayShape } from "./Relay.ts";
import type { RendererShape } from "./Renderer.ts";

export const API_PORT = 3000;

/** The repository root: the build context of both Dockerfiles. */
const repository = fileURLToPath(new URL("../..", import.meta.url));

export const deploySite = Effect.fn(function* (
  hosts: HostsShape,
  database: DatabaseShape,
  /** The cluster's overlay network, which the API and Caddy join. */
  network: string,
  recordings: RecordingsShape,
  /** LiveKit's keys. They exist whether or not the media server does: the API signs room tokens with them. */
  liveKit: Output.Output<LiveKitKeys>,
  /** The media server, while it is up. Without it the live room reports itself off. */
  media: Server | undefined,
  /** The clip renderer, while it exists. Without it the API renders clips itself. */
  renderer: RendererShape | undefined,
  /** The relay, when the live room runs on it instead of LiveKit (D49). */
  relay: RelayShape | undefined,
) {
  const authSecret = yield* Random("AuthSecret", { bytes: 32 });
  const adminPassword = yield* Random("BootstrapAdminPassword", { bytes: 16 });

  const serverImage = yield* Docker.Image("ServerImage", {
    context: hosts.app.context,
    name: `${hosts.prefix}-server`,
    build: { context: repository, dockerfile: "Dockerfile.server" },
  });
  const api = yield* Docker.Service("Api", {
    context: hosts.swarm,
    name: `${hosts.prefix}-api`,
    image: serverImage.imageRef,
    // The image is on the app server only, and so is Postgres.
    constraints: hosts.app.constraints as unknown as string[],
    networks: [{ name: network, aliases: ["api"] }],
    replicas: 1,
    environment: {
      PORT: String(API_PORT),
      // The event log, read models and accounts share the cluster's Postgres.
      DATABASE_URL: database.url,
      BASE_URL: `https://${hosts.app.hostname}`,
      AUTH_SECRET: authSecret.text,
      S3_ENDPOINT: recordings.endpoint,
      // Spaces accepts any region in a signature; the endpoint picks the region.
      S3_REGION: "us-east-1",
      S3_BUCKET: recordings.bucket,
      S3_ACCESS_KEY: recordings.accessKey,
      S3_SECRET_KEY: recordings.secretKey,
      BOOTSTRAP_ADMIN_EMAIL: hosts.settings.adminEmail,
      BOOTSTRAP_ADMIN_PASSWORD: adminPassword.text,
      BOOTSTRAP_ADMIN_NAME: "Admin",
      // A night's title carries its date; without this an evening in New York is dated the next day (UTC).
      TZ: "America/New_York",
      LIVEKIT_API_KEY: liveKit.pipe(Output.map((keys) => keys.apiKey)),
      LIVEKIT_API_SECRET: liveKit.pipe(Output.map((keys) => Redacted.make(keys.apiSecret))),
      ...(media === undefined
        ? {}
        : {
            // The API talks to LiveKit over the private network; browsers use the public address.
            LIVEKIT_HOST: media.privateIp.pipe(Output.map((ip) => `http://${ip}:${PORTS.livekit}`)),
            LIVEKIT_URL: `wss://${media.hostname}`,
          }),
      ...(relay === undefined
        ? {}
        : {
            LIVE_BACKEND: "relay",
            RELAY_PUBLIC_URL: relay.publicUrl,
            RELAY_INTERNAL_URL: relay.internalUrl,
            RELAY_SECRET: relay.secret,
          }),
      ...(hosts.settings.discord === undefined
        ? {}
        : {
            DISCORD_CLIENT_ID: hosts.settings.discord.clientId,
            DISCORD_CLIENT_SECRET: Redacted.make(hosts.settings.discord.clientSecret),
          }),
      MATCH_WORKFLOW: hosts.settings.matchWorkflow ? "on" : "off",
      ...(hosts.settings.nightModule ? { NIGHT_MODULE: hosts.settings.nightModule } : {}),
      ...(renderer === undefined
        ? {}
        : {
            // Clips are rendered in the MicroVM. A replaced MicroVM has a new
            // address and token, and the service rolls to pick them up.
            RENDERER_URL: renderer.url,
            RENDERER_TOKEN: renderer.token,
          }),
      // The tag never changes, so this is what rolls the service to a new build.
      IMAGE_ID: serverImage.imageId,
    } as unknown as Record<string, string>,
  });

  const webImage = yield* Docker.Image("WebImage", {
    context: hosts.app.context,
    name: `${hosts.prefix}-web`,
    build: { context: repository, dockerfile: "Dockerfile.web" },
  });
  const caddyData = yield* Docker.Volume("AppCaddyData", { context: hosts.app.context });
  yield* Docker.Container("AppCaddy", {
    context: hosts.app.context,
    name: `${hosts.prefix}-app-caddy`,
    image: webImage,
    command: CADDY_COMMAND,
    environment: {
      CADDYFILE: relay
        ? relay.upstream.pipe(Output.map((upstream) => appCaddyfile(hosts.app.hostname, `api:${API_PORT}`, upstream)))
        : appCaddyfile(hosts.app.hostname, `api:${API_PORT}`),
      // Ordered after the API service, which Caddy proxies to by name.
      API_SERVICE: api.name as unknown as string,
    },
    volumes: [{ hostPath: caddyData.name as unknown as string, containerPath: "/data" }],
    networks: [{ name: network }],
    ports: [
      { external: 80, internal: 80 },
      { external: 443, internal: 443 },
    ],
    restart: "unless-stopped",
    start: true,
  });

  return { api, url: `https://${hosts.app.hostname}` };
});
