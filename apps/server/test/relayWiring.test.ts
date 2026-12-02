/**
 * The real wiring with the relay chosen: what `main.ts` launches when
 * `LIVE_BACKEND=relay`, built from settings as `readConfig` reads them, on a
 * test Postgres and against the fake relay. Only sign-in is used to get in;
 * the bucket is never reached.
 */
import * as Effect from "effect/Effect";
import { HttpServer } from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { readConfig } from "../src/app/config.ts";
import { relayServices } from "../src/app/layers.ts";
import { serveRelaySite } from "../src/http/app.ts";
import { FakeRelay } from "../src/testing/fakeRelay.ts";
import { freshDatabase } from "../src/testing/postgres.ts";

vi.setConfig({ testTimeout: 60_000 });

const SECRET = "a-relay-secret-shared-by-both-sides-0123456789";
const bucket = mkdtempSync(join(tmpdir(), "relay-wiring-"));
const relay = new FakeRelay({ secret: SECRET, bucket });
let stop: (() => Promise<void>) | undefined;

afterAll(async () => {
  await stop?.();
  await relay.close();
  rmSync(bucket, { recursive: true, force: true });
});

it("starts with LIVE_BACKEND=relay, looks at the relay, and runs the live room on it", async () => {
  const relayUrl = await relay.listen();
  const config = readConfig({
    PORT: "0",
    DATABASE_URL: freshDatabase().url,
    BASE_URL: "http://localhost:5173",
    AUTH_SECRET: "dev-only-secret-dev-only-secret-dev-only",
    // Nothing is listening here; the bucket is not reached by anything this test does.
    S3_ENDPOINT: "http://127.0.0.1:9",
    S3_REGION: "us-east-1",
    S3_BUCKET: "none",
    S3_ACCESS_KEY: "none",
    S3_SECRET_KEY: "none",
    BOOTSTRAP_ADMIN_EMAIL: "admin@example.com",
    BOOTSTRAP_ADMIN_PASSWORD: "a-password-for-the-test-admin",
    LIVE_BACKEND: "relay",
    RELAY_PUBLIC_URL: "https://relay.example.test",
    RELAY_INTERNAL_URL: relayUrl,
    RELAY_SECRET: SECRET,
  });
  expect(config).toMatchObject({ liveBackend: "relay", relay: { internalUrl: relayUrl } });

  const runtime = ManagedRuntime.make(serveRelaySite({ port: 0, host: "127.0.0.1" }).pipe(Layer.provide(relayServices(config))));
  stop = () => runtime.dispose();
  const address = await runtime.runPromise(
    Effect.gen(function* () {
      return (yield* HttpServer).address;
    }),
  );
  if (address._tag === "UnixPathAddress") throw new Error("expected a TCP address");
  const api = `http://127.0.0.1:${address.port}`;
  relay.apiUrl = api;

  // At start-up the API looked at the relay's rooms for itself.
  const deadline = Date.now() + 20_000;
  while (!relay.commands.includes("GET /v1/rooms -> 200")) {
    if (Date.now() > deadline) throw new Error(`the API never looked at the relay: ${JSON.stringify(relay.commands)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  // Sign in as the bootstrapped admin, and join: the answer is the relay's.
  const signIn = await fetch(`${api}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:5173" },
    body: JSON.stringify({ email: "admin@example.com", password: "a-password-for-the-test-admin" }),
  });
  expect(signIn.status).toBe(200);
  const cookie = signIn.headers.getSetCookie().map((each) => each.split(";")[0]).join("; ");
  const status = await fetch(`${api}/api/live`, { headers: { cookie } });
  expect(await status.json()).toEqual({ available: true });
  const join = await fetch(`${api}/api/live/join`, { method: "POST", headers: { cookie, origin: "http://localhost:5173" } });
  expect(join.status).toBe(200);
  const answer = (await join.json()) as { backend: string; url: string; room: string; token: string };
  expect(answer).toMatchObject({ backend: "relay", url: "wss://relay.example.test/v1/signal" });
  expect(relay.isOpen(answer.room)).toBe(true);
  expect(await relay.join(answer.token)).toMatchObject({ peerId: expect.any(String) });

  // The relay's callbacks have their route, and LiveKit's webhook route lets nothing through.
  expect(await relay.announce()).toBe(200);
  const livekit = await fetch(`${api}/api/webhooks/livekit`, { method: "POST", headers: { authorization: "nonsense" }, body: "{}" });
  expect(livekit.status).toBe(401);
});
