/**
 * The relay on the app server (D49): mediasoup for the live room and GStreamer
 * recording every track, from `apps/relay/Dockerfile`, built on the server
 * like the site's images.
 *
 * Host networking, as the relay's own development setup uses: media arrives
 * on one public port (UDP and TCP), and the HTTP port is reached only through
 * the app server's Caddy (`/v1/*`) and over the private network by the API.
 */
import * as Docker from "@alchemy.run/docker";
import * as Output from "alchemy/Output";
import { Random } from "alchemy/Random";
import * as Effect from "effect/Effect";
import type * as Redacted from "effect/Redacted";
import { fileURLToPath } from "node:url";
import { RELAY_MEDIA_PORT } from "./firewallRules.ts";
import type { HostsShape } from "./Hosts.ts";
import type { RecordingsShape } from "./Recordings.ts";

export const RELAY_HTTP_PORT = 8787;

const repository = fileURLToPath(new URL("../..", import.meta.url));

export interface RelayShape {
  /** Shared with the API: it signs tokens and commands, the relay signs callbacks. */
  readonly secret: Output.Output<Redacted.Redacted<string>>;
  /** Where browsers, OBS and the companion reach it: the site's own origin. */
  readonly publicUrl: string;
  /** Where the API reaches it: the app server's private address. */
  readonly internalUrl: Output.Output<string>;
  /** `host:port` for the app server's Caddy. */
  readonly upstream: Output.Output<string>;
}

/** The secret and addresses, which the API needs before the relay itself is deployed. */
export const relayShape = Effect.fn(function* (hosts: HostsShape) {
  const secret = yield* Random("RelaySecret", { bytes: 32 });
  const upstream = hosts.app.privateIp.pipe(Output.map((ip) => `${ip}:${RELAY_HTTP_PORT}`));
  return {
    secret: secret.text,
    publicUrl: `https://${hosts.app.hostname}`,
    internalUrl: upstream.pipe(Output.map((address) => `http://${address}`)),
    upstream,
  } satisfies RelayShape;
});

export const deployRelay = Effect.fn(function* (hosts: HostsShape, relay: RelayShape, recordings: RecordingsShape) {
  const image = yield* Docker.Image("RelayImage", {
    context: hosts.app.context,
    name: `${hosts.prefix}-relay`,
    build: { context: repository, dockerfile: "apps/relay/Dockerfile" },
  });
  return yield* Docker.Container("Relay", {
    context: hosts.app.context,
    name: `${hosts.prefix}-relay`,
    image,
    networkMode: "host",
    restart: "unless-stopped",
    start: true,
    environment: {
      RELAY_SECRET: relay.secret,
      // Callbacks go to the site's public address, through Caddy.
      RELAY_API_URL: relay.publicUrl,
      RELAY_HTTP_PORT: String(RELAY_HTTP_PORT),
      RELAY_MEDIA_PORT: String(RELAY_MEDIA_PORT),
      RELAY_LISTEN_IPS: "0.0.0.0",
      RELAY_ANNOUNCED_ADDRESS: hosts.app.publicIp,
      RELAY_S3_ENDPOINT: recordings.endpoint,
      RELAY_S3_REGION: "us-east-1",
      RELAY_S3_BUCKET: recordings.bucket,
      RELAY_S3_ACCESS_KEY: recordings.accessKey,
      RELAY_S3_SECRET_KEY: recordings.secretKey,
      // The tag never changes, so this is what replaces the container on a new build.
      IMAGE_ID: image.imageId,
    } as unknown as Record<string, string>,
  });
});
