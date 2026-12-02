// The relay's settings, read from the environment. The names are the
// contract's (`RELAY_ENV` in packages/core/src/relay.ts); the few extras at the
// bottom are for tests and tuning and have defaults that suit production.
import { RELAY_ENV, RELAY_SECRET_MIN_LENGTH } from "@smash-clips/core";
import type { S3Config } from "./s3.ts";

export type Config = {
  secret: string;
  /** The API's origin, without a trailing slash. */
  apiUrl: string;
  httpPort: number;
  mediaPort: number;
  listenIps: string[];
  announcedAddress: string | undefined;
  s3: S3Config;
  /** Where the live recorder writes pieces before they are uploaded. */
  spoolDir: string;
  /** False runs without the live recorder (health then says `off`). */
  liveRecorder: boolean;
  /** The recorder's command line; undefined is `python3 -u recorder/recorder.py`. */
  recorderCommand: string[] | undefined;
  /** The first local UDP port mediasoup sends copies to for the recorder. */
  recorderBasePort: number;
  /** Serves `GET /v1/debug/stats` (signed) for the test scripts. */
  debug: boolean;
};

export type ConfigResult = { ok: true; config: Config } | { ok: false; problems: string[] };

const port = (value: string | undefined, fallback: number): number | undefined => {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
};

/** Reads the settings, or says everything that is wrong with them at once. */
export const parseConfig = (env: Record<string, string | undefined>): ConfigResult => {
  const problems: string[] = [];
  const need = (name: string): string => {
    const value = env[name]?.trim() ?? "";
    if (value === "") problems.push(`${name} is not set`);
    return value;
  };

  const secret = env[RELAY_ENV.secret] ?? "";
  if (secret.length < RELAY_SECRET_MIN_LENGTH) problems.push(`${RELAY_ENV.secret} must be at least ${RELAY_SECRET_MIN_LENGTH} characters`);
  const apiUrl = need(RELAY_ENV.apiUrl).replace(/\/+$/, "");
  if (apiUrl !== "" && !/^https?:\/\//.test(apiUrl)) problems.push(`${RELAY_ENV.apiUrl} must be an http or https origin`);

  const httpPort = port(env[RELAY_ENV.httpPort], 8787);
  if (httpPort === undefined) problems.push(`${RELAY_ENV.httpPort} is not a port`);
  const mediaPort = port(env[RELAY_ENV.mediaPort], 44444);
  if (mediaPort === undefined) problems.push(`${RELAY_ENV.mediaPort} is not a port`);

  const listenIps = (env[RELAY_ENV.listenIps] ?? "127.0.0.1").split(",").map((ip) => ip.trim()).filter((ip) => ip !== "");
  if (listenIps.length === 0) problems.push(`${RELAY_ENV.listenIps} names no address`);
  const announcedAddress = env[RELAY_ENV.announcedAddress]?.trim() || undefined;
  // A wildcard address cannot be offered to a client as a place to send media.
  if (announcedAddress === undefined && listenIps.some((ip) => ip === "0.0.0.0" || ip === "::")) {
    problems.push(`${RELAY_ENV.listenIps} has a wildcard address, so ${RELAY_ENV.announcedAddress} must be set`);
  }

  const s3: S3Config = {
    endpoint: need(RELAY_ENV.s3Endpoint).replace(/\/+$/, ""),
    region: env[RELAY_ENV.s3Region]?.trim() || "us-east-1",
    bucket: need(RELAY_ENV.s3Bucket),
    accessKey: need(RELAY_ENV.s3AccessKey),
    secretKey: need(RELAY_ENV.s3SecretKey),
  };

  let recorderCommand: string[] | undefined;
  if (env["RELAY_RECORDER_CMD"]) {
    try {
      const parsed: unknown = JSON.parse(env["RELAY_RECORDER_CMD"]);
      if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((part) => typeof part === "string")) throw new Error("not a list of strings");
      recorderCommand = parsed;
    } catch {
      problems.push("RELAY_RECORDER_CMD must be a JSON list of strings");
    }
  }
  const recorderBasePort = port(env["RELAY_RECORDER_BASE_PORT"], 47000);
  if (recorderBasePort === undefined) problems.push("RELAY_RECORDER_BASE_PORT is not a port");

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    config: {
      secret,
      apiUrl,
      httpPort: httpPort!,
      mediaPort: mediaPort!,
      listenIps,
      announcedAddress,
      s3,
      spoolDir: env["RELAY_SPOOL_DIR"]?.trim() || "/tmp/sc-relay-spool",
      liveRecorder: env["RELAY_RECORDER"]?.trim() !== "off",
      recorderCommand,
      recorderBasePort: recorderBasePort!,
      debug: env["RELAY_DEBUG"]?.trim() === "1",
    },
  };
};
