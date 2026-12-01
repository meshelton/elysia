/**
 * Deploy-time settings, read from the environment with spike-sized defaults.
 * Only read while deploying; runners never see them.
 */
import { homedir } from "node:os";
import { join } from "node:path";

const env = (name: string, fallback: string): string => process.env[name] || fallback;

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
  /**
   * The media server only exists while this is true. Deploying with
   * `SC_MEDIA=off` destroys it (Droplet, firewall, DNS record, LiveKit) and
   * leaves the app server running. See docs/DECISIONS.md (D6).
   */
  media: boolean;
  /** Public key installed for root on both servers. */
  sshPublicKeyPath: string;
  /** Who may reach port 22. Deploys run Docker over SSH. */
  sshFrom: string[];
  /** Opens 34197/UDP on the app server for the Factorio module. */
  factorio: boolean;
}

export const settings = (): Settings => ({
  domain: env("SC_DOMAIN", "elysia.game"),
  appHost: env("SC_APP_HOST", "clips"),
  liveHost: env("SC_LIVE_HOST", "live"),
  region: env("SC_REGION", "nyc3"),
  image: env("SC_IMAGE", "ubuntu-24-04-x64"),
  appSize: env("SC_APP_SIZE", "s-2vcpu-4gb"),
  // NYC3 has no CPU-Optimized sizes on this account (docs/DECISIONS.md, D8).
  mediaSize: env("SC_MEDIA_SIZE", "s-4vcpu-8gb-amd"),
  media: env("SC_MEDIA", "on") !== "off",
  sshPublicKeyPath: env("SC_SSH_PUBLIC_KEY", join(homedir(), ".ssh", "id_ed25519.pub")),
  sshFrom: env("SC_SSH_FROM", "0.0.0.0/0,::/0").split(","),
  factorio: env("SC_FACTORIO", "off") === "on",
});
