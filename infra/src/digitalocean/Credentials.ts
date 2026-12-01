/**
 * DigitalOcean credentials for the stack.
 *
 * Order: the SDK's environment variables (DIGITALOCEAN_TOKEN and friends),
 * then the token `doctl auth init` saved. The token is never logged.
 */
import * as DigitalOcean from "@distilled.cloud/digitalocean";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const ENV_NAMES = ["DIGITALOCEAN_TOKEN", "DIGITALOCEAN_ACCESS_TOKEN", "DIGITALOCEAN_API_KEY"];

/** The `access-token:` line of doctl's config, or undefined. */
export const tokenFromDoctlConfig = (yaml: string): string | undefined =>
  yaml.match(/^access-token:\s*"?([^"\s]+)"?\s*$/m)?.[1];

const resolveToken = Effect.gen(function* () {
  for (const name of ENV_NAMES) {
    const value = process.env[name];
    if (value) return value;
  }
  const config = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "doctl", "config.yaml");
  const yaml = yield* Effect.tryPromise(() => readFile(config, "utf8")).pipe(
    Effect.orElseSucceed(() => ""),
  );
  const token = tokenFromDoctlConfig(yaml);
  if (!token) {
    return yield* Effect.die(
      new Error(`No DigitalOcean token: set DIGITALOCEAN_TOKEN or run "doctl auth init".`),
    );
  }
  return token;
});

export const CredentialsLive: Layer.Layer<DigitalOcean.Credentials> = Layer.succeed(
  DigitalOcean.Credentials,
  Effect.map(Effect.cached(resolveToken).pipe(Effect.flatten), (token) => ({
    apiKey: Redacted.make(token),
    apiBaseUrl: process.env.DIGITALOCEAN_API_BASE_URL ?? DigitalOcean.DEFAULT_API_BASE_URL,
  })),
);
