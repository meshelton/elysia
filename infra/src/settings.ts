/**
 * Deploy-time settings, read from the environment with spike-sized defaults.
 * Only read while deploying; runners never see them.
 */
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const env = (name: string, fallback: string): string => process.env[name] || fallback;

/**
 * An idle timeout for the renderer, checked. The API accepts anything, but
 * the proof showed timeouts under a minute pausing the MicroVM in the middle
 * of a render (docs/spikes/microvm-renderer.md), so those are refused here.
 */
export const idleTimeout = (value: string): string => {
  const match = value.match(/^(\d+)([smh])$/);
  const seconds = match ? Number(match[1]) * { s: 1, m: 60, h: 3600 }[match[2] as "s" | "m" | "h"] : Number.NaN;
  if (!(seconds >= 60 && seconds <= 7200)) {
    throw new Error(`SC_RENDERER_IDLE must be between 1m and 2h, written like 90s, 1m or 2h (got ${value})`);
  }
  return value;
};

export interface DiscordApp {
  readonly clientId: string;
  readonly clientSecret: string;
}

/**
 * The Discord app's id and secret from a note written as
 * `client_id=…` and `client_secret=…` lines (the 1Password note's format).
 * Throws, naming what is missing and never a value, when either is absent.
 */
export const parseDiscordNote = (text: string): DiscordApp => {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at > 0) values.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
  }
  const clientId = values.get("client_id");
  const clientSecret = values.get("client_secret");
  const missing = [clientId ? undefined : "client_id", clientSecret ? undefined : "client_secret"].filter(Boolean);
  if (missing.length > 0) throw new Error(`the Discord note has no ${missing.join(" or ")}`);
  return { clientId: clientId!, clientSecret: clientSecret! };
};

/**
 * "Continue with Discord" (D51). `SC_DISCORD=off`: none. Otherwise the app
 * comes from `SC_DISCORD_CLIENT_ID` and `SC_DISCORD_CLIENT_SECRET`, or else
 * from the 1Password note `SC_DISCORD_OP_ITEM` (default "elysia - discord
 * app") read with the `op` command line. A deploy that cannot read it stops,
 * rather than quietly deploying a site whose Discord sign-in vanished.
 */
const discordApp = (): DiscordApp | undefined => {
  if (env("SC_DISCORD", "on") === "off") return undefined;
  const clientId = process.env.SC_DISCORD_CLIENT_ID;
  const clientSecret = process.env.SC_DISCORD_CLIENT_SECRET;
  if (clientId && clientSecret) return { clientId, clientSecret };
  const item = env("SC_DISCORD_OP_ITEM", "elysia - discord app");
  let note: string;
  try {
    note = execFileSync("op", ["item", "get", item, "--fields", "notesPlain", "--reveal"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new Error(
      `could not read the Discord app from 1Password ("${item}"): sign in with \`op signin\`, set SC_DISCORD_CLIENT_ID and SC_DISCORD_CLIENT_SECRET, or deploy with SC_DISCORD=off`,
    );
  }
  // `op` quotes a multi-line field; the quotes are not part of the note.
  return parseDiscordNote(note.trim().replace(/^"|"$/g, ""));
};

export interface Settings {
  /** A domain hosted on DigitalOcean DNS. */
  domain: string;
  /** Host part of the site's name: `<appHost>.<domain>`. */
  appHost: string;
  /** Host part of LiveKit's name: `<liveHost>.<domain>`. */
  liveHost: string;
  region: string;
  image: string;
  appSize: string;
  mediaSize: string;
  mediaFallbackSizes: string[];
  /** Start the media server from a prebuilt snapshot instead of installing everything each time. */
  mediaImage: boolean;
  /**
   * The media server only exists while this is true. Deploying with
   * `SC_MEDIA=off` destroys it (Droplet, firewall, DNS record, LiveKit) and
   * leaves the app server running. See docs/DECISIONS.md (D6).
   */
  media: boolean;
  /**
   * The live room runs on the relay (mediasoup and GStreamer, D38 to D46) on
   * the app server, instead of LiveKit on the media server. On unless
   * `SC_RELAY=off`; with it on, the media server is off unless `SC_MEDIA=on`
   * (D49).
   */
  relay: boolean;
  /** Matches are cut during the night as the game module's rules see them end (`MATCH_WORKFLOW`). */
  matchWorkflow: boolean;
  /** The game every live night is a night of (`NIGHT_MODULE`), or empty for none. */
  nightModule: string;
  /**
   * The clip renderer (a container registry and a MicroVM) only exists while
   * this is true. Deploying with `SC_RENDERER=off` destroys both, and the API
   * renders clips itself. See docs/DECISIONS.md (D33).
   */
  renderer: boolean;
  /** Where the MicroVM and its registry live. MicroVMs exist only in `mkc1`. */
  rendererRegion: string;
  /** vCPUs of the MicroVM: 1, 2, 4, 8 or 16. Memory follows at 2 GiB each. */
  rendererCpus: number;
  /** How long the MicroVM stays up after its last request. Under a minute breaks renders. */
  rendererIdleTimeout: string;
  /** Megabytes of memory the renderer keeps warm. The proof used 1500 on 4 vCPUs. */
  rendererWarmMegabytes: number;
  /** Public key installed for root on both servers. */
  sshPublicKeyPath: string;
  /** Who may reach port 22. Deploys run Docker over SSH. */
  sshFrom: string[];
  /** Opens 34197/UDP on the app server for the Factorio module. */
  factorio: boolean;
  /** The first admin's sign-in address. Its password is generated by the stack. */
  adminEmail: string;
  /** The site's Discord app, or undefined for email and password only. */
  discord: DiscordApp | undefined;
}

export const settings = (): Settings => {
  const relay = env("SC_RELAY", "on") !== "off";
  return {
    domain: env("SC_DOMAIN", "elysia.game"),
    appHost: env("SC_APP_HOST", "clips"),
    liveHost: env("SC_LIVE_HOST", "live"),
    region: env("SC_REGION", "nyc3"),
    image: env("SC_IMAGE", "ubuntu-24-04-x64"),
    appSize: env("SC_APP_SIZE", "s-2vcpu-4gb"),
    // NYC3 has no CPU-Optimized sizes on this account (docs/DECISIONS.md, D8),
    // and which 4 vCPU size it offers changes from day to day (D31), so the
    // media server takes the first of these it can get.
    mediaSize: env("SC_MEDIA_SIZE", "s-4vcpu-8gb-amd"),
    mediaFallbackSizes: env("SC_MEDIA_FALLBACK_SIZES", "s-4vcpu-8gb-intel,s-4vcpu-8gb").split(",").filter(Boolean),
    mediaImage: env("SC_MEDIA_IMAGE", "on") !== "off",
    media: env("SC_MEDIA", relay ? "off" : "on") !== "off",
    relay,
    matchWorkflow: env("SC_MATCH_WORKFLOW", "on") !== "off",
    nightModule: process.env.SC_NIGHT_MODULE ?? "smash",
    renderer: env("SC_RENDERER", "on") !== "off",
    rendererRegion: env("SC_RENDERER_REGION", "mkc1"),
    rendererCpus: Number(env("SC_RENDERER_CPUS", "4")),
    rendererIdleTimeout: idleTimeout(env("SC_RENDERER_IDLE", "1m")),
    rendererWarmMegabytes: Number(env("SC_RENDERER_WARM_MB", "1500")),
    sshPublicKeyPath: env("SC_SSH_PUBLIC_KEY", join(homedir(), ".ssh", "id_ed25519.pub")),
    sshFrom: env("SC_SSH_FROM", "0.0.0.0/0,::/0").split(","),
    factorio: env("SC_FACTORIO", "off") === "on",
    adminEmail: env("SC_ADMIN_EMAIL", "admin@elysia.game"),
    discord: discordApp(),
  };
};
