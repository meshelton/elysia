import { parseLiveBackend, RELAY_ENV, RELAY_SECRET_MIN_LENGTH, type LiveBackend } from "@smash-clips/core";

/** The server's settings, read from the environment. Every one is required unless noted. */
export interface ServerConfig {
  readonly port: number;
  /** Postgres connection URL. Holds the event log, read models and accounts. */
  readonly databaseUrl: string;
  /** The site's public address, e.g. `https://clips.example.com`. Used for invite links and cookie checks. */
  readonly baseUrl: string;
  /** Signs session cookies. Long and random. */
  readonly authSecret: string;
  /** `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET`: the site's Discord app, for "Continue with Discord" (D51). Both or neither. */
  readonly discord?: { readonly clientId: string; readonly clientSecret: string };
  readonly media: {
    readonly endpoint: string;
    readonly region: string;
    readonly bucket: string;
    readonly accessKey: string;
    readonly secretKey: string;
  };
  /**
   * Optional: without the keys there is no live room at all. With keys but no
   * `host`, the media server is off: the live room says so, and webhooks that
   * are still on their way are verified as usual.
   */
  readonly liveKit?: {
    readonly apiKey: string;
    readonly apiSecret: string;
    /** LiveKit's API on the private network, e.g. `http://10.0.0.3:7880`. */
    readonly host?: string;
    /** What browsers connect to, e.g. `wss://live.example.com`. */
    readonly publicUrl?: string;
  };
  /**
   * Which media server runs the live room: `LIVE_BACKEND`, LiveKit when
   * unset (DECISIONS.md D40, D43).
   */
  readonly liveBackend: LiveBackend;
  /** Present exactly when the relay runs the live room. */
  readonly relay?: {
    /** The relay as browsers and OBS reach it, e.g. `https://relay.example.com`. */
    readonly publicUrl: string;
    /** The relay as this server reaches it for commands, e.g. `http://relay:8787`. The public address when unset. */
    readonly internalUrl: string;
    /** The secret shared with the relay: signs tokens and commands, checks callbacks. */
    readonly secret: string;
    /**
     * How long a room may stay empty before its night is ended, in seconds:
     * `RELAY_EMPTY_ROOM_SECONDS`. For trying the rule out without waiting
     * five minutes; unset, it is the contract's `RELAY_EMPTY_ROOM_SECONDS`.
     */
    readonly emptyRoomSeconds?: number;
  };
  /**
   * Optional: the clip renderer (apps/renderer; in production a MicroVM).
   * With it, clips are rendered there and this process is the fallback.
   * Without it, clips are rendered in this process.
   */
  readonly renderer?: {
    /** Its address, e.g. `https://<id>.mkc1.microvm.ondigitalocean.com`. */
    readonly url: string;
    /** Sent as `Authorization: Bearer <token>` with every job. */
    readonly token: string;
  };
  /**
   * Whether an ended match starts the workflow that makes it watchable
   * (`matches/MatchWatchableWorkflow.ts`). Off unless `MATCH_WORKFLOW=on`.
   */
  readonly matchWorkflow: boolean;
  /**
   * Game detectors (DECISIONS.md D47). Every part is off unless switched on.
   */
  readonly detection: {
    /** `DETECTORS`: each module's detector program, as `<module id>=<path>` separated by commas. */
    readonly programs: Readonly<Record<string, string>>;
    /** `DETECTION_OFFLINE=on`: an assembled night's game feed is watched by its module's detector, and that run replaces the live one. */
    readonly offline: boolean;
    /** `DETECTION_LIVE=on` (relay only): a night's game feed is watched while the night is on. */
    readonly live: boolean;
    /**
     * `DETECTION_DECODER`: the command, split on spaces, that turns a track's
     * RTP into the stream a live detector reads (`packages/vision/live/decode.py`
     * and its arguments are added after it). Default `python3 <that file>`.
     */
    readonly decoder?: ReadonlyArray<string>;
    /** `NIGHT_MODULE`: the game a night started by the live room is a night of. Unset: none until a detector says so. */
    readonly nightModule?: string;
  };
  /** Optional: creates the first admin when there are no users at all. */
  readonly bootstrapAdmin?: { readonly email: string; readonly password: string; readonly name: string };
}

/** A setting is missing or malformed. Names the variable, never its value. */
export class ConfigError extends Error {
  readonly _tag = "ConfigError";
}

/** An origin and nothing more: `http(s)://host[:port]`, with no path, query or credentials. */
const isOrigin = (value: string): boolean => /^https?:\/\/[^/?#@\s]+\/?$/i.test(value);

/**
 * The relay's settings, needed only when it runs the live room. The server
 * refuses to start without them rather than hand out tokens nobody accepts.
 */
const readRelay = (env: Record<string, string | undefined>, need: (name: string) => string): NonNullable<ServerConfig["relay"]> => {
  const publicUrl = need(RELAY_ENV.publicUrl);
  if (!isOrigin(publicUrl)) throw new ConfigError(`${RELAY_ENV.publicUrl} must be an http(s) address with no path`);
  const internalUrl = env[RELAY_ENV.internalUrl] || publicUrl;
  if (!isOrigin(internalUrl)) throw new ConfigError(`${RELAY_ENV.internalUrl} must be an http(s) address with no path`);
  const secret = need(RELAY_ENV.secret);
  if (secret.length < RELAY_SECRET_MIN_LENGTH) {
    throw new ConfigError(`${RELAY_ENV.secret} must be at least ${RELAY_SECRET_MIN_LENGTH} characters`);
  }
  const wait = env.RELAY_EMPTY_ROOM_SECONDS;
  const emptyRoomSeconds = wait === undefined || wait === "" ? undefined : Number(wait);
  if (emptyRoomSeconds !== undefined && !(Number.isFinite(emptyRoomSeconds) && emptyRoomSeconds > 0)) {
    throw new ConfigError("RELAY_EMPTY_ROOM_SECONDS must be a number of seconds above zero");
  }
  return {
    publicUrl: publicUrl.replace(/\/$/, ""),
    internalUrl: internalUrl.replace(/\/$/, ""),
    secret,
    ...(emptyRoomSeconds === undefined ? {} : { emptyRoomSeconds }),
  };
};

export const readConfig = (env: Record<string, string | undefined> = process.env): ServerConfig => {
  const need = (name: string): string => {
    const value = env[name];
    if (!value) throw new ConfigError(`missing environment variable ${name}`);
    return value;
  };
  const port = Number(env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError("PORT must be a port number");
  const discordId = env.DISCORD_CLIENT_ID || undefined;
  const discordSecret = env.DISCORD_CLIENT_SECRET || undefined;
  if ((discordId === undefined) !== (discordSecret === undefined)) {
    throw new ConfigError("set both DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET, or neither");
  }
  const authSecret = need("AUTH_SECRET");
  if (authSecret.length < 32) throw new ConfigError("AUTH_SECRET must be at least 32 characters");
  const email = env.BOOTSTRAP_ADMIN_EMAIL;
  const password = env.BOOTSTRAP_ADMIN_PASSWORD;
  if ((email === undefined) !== (password === undefined)) {
    throw new ConfigError("set both BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD, or neither");
  }
  const liveKey = env.LIVEKIT_API_KEY;
  const liveSecret = env.LIVEKIT_API_SECRET;
  if ((liveKey === undefined) !== (liveSecret === undefined)) {
    throw new ConfigError("set both LIVEKIT_API_KEY and LIVEKIT_API_SECRET, or neither");
  }
  if ((env.LIVEKIT_HOST === undefined) !== (env.LIVEKIT_URL === undefined)) {
    throw new ConfigError("set both LIVEKIT_HOST and LIVEKIT_URL, or neither");
  }
  if (env.LIVEKIT_HOST !== undefined && liveKey === undefined) {
    throw new ConfigError("LIVEKIT_HOST needs LIVEKIT_API_KEY and LIVEKIT_API_SECRET");
  }
  const rendererUrl = env.RENDERER_URL;
  const rendererToken = env.RENDERER_TOKEN;
  if (Boolean(rendererUrl) !== Boolean(rendererToken)) {
    throw new ConfigError("set both RENDERER_URL and RENDERER_TOKEN, or neither");
  }
  if (rendererUrl && !/^https?:\/\/[^/?#\s]+\/?$/i.test(rendererUrl)) {
    throw new ConfigError("RENDERER_URL must be an http(s) address with no path");
  }
  const liveBackend = parseLiveBackend(env[RELAY_ENV.liveBackend]);
  if (liveBackend === undefined) throw new ConfigError(`${RELAY_ENV.liveBackend} must be livekit or relay`);
  const relay = liveBackend === "relay" ? readRelay(env, need) : undefined;
  const matchWorkflow = env.MATCH_WORKFLOW ?? "off";
  if (matchWorkflow !== "on" && matchWorkflow !== "off" && matchWorkflow !== "") {
    throw new ConfigError("MATCH_WORKFLOW must be on or off");
  }
  const onOff = (name: string): boolean => {
    const value = env[name] ?? "off";
    if (value !== "on" && value !== "off" && value !== "") throw new ConfigError(`${name} must be on or off`);
    return value === "on";
  };
  const programs: Record<string, string> = {};
  for (const entry of (env.DETECTORS ?? "").split(",").map((each) => each.trim()).filter((each) => each !== "")) {
    const at = entry.indexOf("=");
    if (at <= 0 || at === entry.length - 1) throw new ConfigError("DETECTORS must be <module id>=<path>, separated by commas");
    programs[entry.slice(0, at).trim()] = entry.slice(at + 1).trim();
  }
  const live = onOff("DETECTION_LIVE");
  if (live && liveBackend !== "relay") throw new ConfigError("DETECTION_LIVE needs LIVE_BACKEND=relay");
  const decoder = (env.DETECTION_DECODER ?? "").split(" ").filter((each) => each !== "");
  const nightModule = env.NIGHT_MODULE || undefined;
  return {
    port,
    liveBackend,
    detection: {
      programs,
      offline: onOff("DETECTION_OFFLINE"),
      live,
      ...(decoder.length === 0 ? {} : { decoder }),
      ...(nightModule === undefined ? {} : { nightModule }),
    },
    ...(relay === undefined ? {} : { relay }),
    matchWorkflow: matchWorkflow === "on",
    databaseUrl: need("DATABASE_URL"),
    baseUrl: need("BASE_URL").replace(/\/$/, ""),
    authSecret,
    ...(discordId && discordSecret ? { discord: { clientId: discordId, clientSecret: discordSecret } } : {}),
    media: {
      endpoint: need("S3_ENDPOINT"),
      region: need("S3_REGION"),
      bucket: need("S3_BUCKET"),
      accessKey: need("S3_ACCESS_KEY"),
      secretKey: need("S3_SECRET_KEY"),
    },
    ...(liveKey && liveSecret
      ? {
          liveKit: {
            apiKey: liveKey,
            apiSecret: liveSecret,
            ...(env.LIVEKIT_HOST && env.LIVEKIT_URL ? { host: env.LIVEKIT_HOST, publicUrl: env.LIVEKIT_URL } : {}),
          },
        }
      : {}),
    ...(rendererUrl && rendererToken ? { renderer: { url: rendererUrl.replace(/\/$/, ""), token: rendererToken } } : {}),
    ...(email && password ? { bootstrapAdmin: { email, password, name: env.BOOTSTRAP_ADMIN_NAME ?? "Admin" } } : {}),
  };
};
