/**
 * Phase 1 spike API: a small HTTP service on the app server.
 *
 * - GET  /health
 * - GET  /cross-pool?id=<request id>   starts the CrossPoolCheck workflow on
 *   the app pool, waits for it, and returns where each half ran.
 * - GET  /run?executionId=<id>         reads a run's status without starting anything.
 * - POST /token                        a LiveKit room token; creates the room with auto egress.
 * - POST /webhooks/livekit             LiveKit's webhooks, signature-checked.
 * - GET  /webhooks                     the webhooks recorded so far.
 *
 * /token and /webhooks need the spike key in `x-spike-key`: there are no
 * accounts until phase 2, and the room must not be open to the internet.
 */
import * as Docker from "@alchemy.run/docker";
import { Database as ClusterDatabase } from "@alchemy.run/effect-cluster/Database";
import {
  autoEgress,
  CrossPoolCheck,
  invalidTokenRequest,
  makeWebhookLog,
  roomToken,
  summarize,
  verifyWebhook,
  WebhookRejected,
} from "@smash-clips/server";
import * as Output from "alchemy/Output";
import { Random } from "alchemy/Random";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import { RoomServiceClient } from "livekit-server-sdk";
import { Database } from "./cluster/Pools.ts";
import { Hosts, HostsLive } from "./Hosts.ts";
import { PORTS } from "./media/config.ts";
import { liveKitKeys, WEBHOOK_PATH } from "./media/Media.ts";
import { Recordings, RecordingsLive } from "./Recordings.ts";

export const API_PORT = 3000;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, x-spike-key",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};

const json = (body: unknown, status = 200) => HttpServerResponse.json(body, { status, headers: CORS });

export default class Api extends Docker.Service<Api>()(
  "Api",
  Effect.gen(function* () {
    // The running service evaluates this too, where only the port matters.
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url, port: API_PORT };
    const hosts = yield* Hosts;
    const database = yield* ClusterDatabase;
    const recordings = yield* Recordings;
    const keys = yield* liveKitKeys;
    const spikeKey = yield* Random("SpikeAccessKey", { bytes: 24 });
    const environment: Record<string, unknown> = {
      LIVEKIT_API_KEY: keys.pipe(Output.map((k) => k.apiKey)),
      LIVEKIT_API_SECRET: keys.pipe(Output.map((k) => Redacted.make(k.apiSecret))),
      SPIKE_ACCESS_KEY: spikeKey.text,
      RECORDINGS_BUCKET: recordings.bucket,
      RECORDINGS_ENDPOINT: recordings.endpoint,
      RECORDINGS_REGION: recordings.region,
      RECORDINGS_ACCESS_KEY: recordings.accessKey,
      RECORDINGS_SECRET_KEY: recordings.secretKey,
    };
    if (hosts.media) {
      // LiveKit's API over the private network; browsers use the public name.
      environment.LIVEKIT_HOST = hosts.media.privateIp.pipe(
        Output.map((ip) => `http://${ip}:${PORTS.livekit}`),
      );
      environment.LIVEKIT_PUBLIC_URL = `wss://${hosts.media.hostname}`;
    }
    return {
      context: hosts.swarm,
      name: `${hosts.prefix}-api`,
      main: import.meta.url,
      port: API_PORT,
      // The image is built on the app server and never pushed, so it stays there.
      constraints: hosts.app.constraints as unknown as string[],
      networks: database.network?.kind === "docker" ? [{ name: database.network.name, aliases: ["api"] }] : [],
      environment: environment as Record<string, string>,
      replicas: 1,
    };
  }).pipe(Effect.provide(Database), Effect.provide(RecordingsLive), Effect.provide(HostsLive)),
  Effect.gen(function* () {
    const checks = yield* CrossPoolCheck;
    const env = process.env;
    const keys = { apiKey: env.LIVEKIT_API_KEY ?? "", apiSecret: env.LIVEKIT_API_SECRET ?? "" };
    const webhooks = makeWebhookLog();

    const authorized = (request: HttpServerRequest) =>
      Boolean(env.SPIKE_ACCESS_KEY) && request.headers["x-spike-key"] === env.SPIKE_ACCESS_KEY;

    const token = Effect.fn(function* (request: HttpServerRequest) {
      if (!authorized(request)) return yield* json({ error: "missing or wrong x-spike-key" }, 401);
      const body = (yield* request.json.pipe(Effect.orElseSucceed(() => ({})))) as {
        identity?: string;
        name?: string;
        room?: string;
      };
      const invalid = invalidTokenRequest(body);
      if (invalid) return yield* json({ error: invalid }, 400);
      if (!env.LIVEKIT_HOST) return yield* json({ error: "the media server is off" }, 503);
      const { identity, name, room } = body as { identity: string; name?: string; room: string };
      // Auto egress is a property of the room, set when it is created.
      // Creating a room that already exists returns it unchanged.
      yield* Effect.tryPromise(() =>
        new RoomServiceClient(env.LIVEKIT_HOST!, keys.apiKey, keys.apiSecret).createRoom({
          name: room,
          emptyTimeout: 60,
          departureTimeout: 20,
          egress: autoEgress({
            bucket: env.RECORDINGS_BUCKET ?? "",
            endpoint: env.RECORDINGS_ENDPOINT ?? "",
            region: env.RECORDINGS_REGION ?? "",
            accessKey: env.RECORDINGS_ACCESS_KEY ?? "",
            secret: env.RECORDINGS_SECRET_KEY ?? "",
          }),
        }),
      );
      const jwt = yield* Effect.tryPromise(() => roomToken(keys, { identity, name, room }));
      return yield* json({ token: jwt, url: env.LIVEKIT_PUBLIC_URL, room, identity });
    });

    const webhook = Effect.fn(function* (request: HttpServerRequest) {
      // The signature covers the exact bytes, so read the body as text.
      const body = yield* request.text;
      const event = yield* Effect.tryPromise({
        try: () => verifyWebhook(keys, body, request.headers["authorization"]),
        catch: (error) => (error instanceof WebhookRejected ? error : new WebhookRejected(String(error))),
      }).pipe(Effect.catch((rejected) => Effect.succeed(rejected)));
      if (event instanceof WebhookRejected) return yield* json({ error: event.message }, 401);
      return yield* json({ status: webhooks.record(summarize(event)) });
    });

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        const url = new URL(request.url, "http://api");
        if (request.method === "OPTIONS") return HttpServerResponse.empty({ status: 204, headers: CORS });
        if (url.pathname === "/health") return HttpServerResponse.text("ok");
        if (url.pathname === "/token" && request.method === "POST") return yield* token(request);
        if (url.pathname === WEBHOOK_PATH && request.method === "POST") return yield* webhook(request);
        if (url.pathname === "/webhooks") {
          if (!authorized(request)) return yield* json({ error: "missing or wrong x-spike-key" }, 401);
          return yield* json({ events: webhooks.list() });
        }
        if (url.pathname === "/cross-pool") {
          const requestId = url.searchParams.get("id") ?? crypto.randomUUID();
          const run = yield* checks.start({ requestId });
          // Poll until the run settles; the workflow itself takes well under a second.
          const status = yield* run.status.pipe(
            Effect.repeat({
              schedule: Schedule.spaced("250 millis"),
              times: 80,
              until: (s: { _tag: string }) => s._tag !== "Running" && s._tag !== "NotStarted",
            }),
          );
          return yield* json({ requestId, executionId: run.executionId, status });
        }
        if (url.pathname === "/run") {
          const executionId = url.searchParams.get("executionId") ?? "";
          const status = yield* checks.get(executionId).status;
          return yield* json({ executionId, status });
        }
        return HttpServerResponse.text("not found", { status: 404 });
      }).pipe(Effect.orDie),
    };
  }),
) {}
