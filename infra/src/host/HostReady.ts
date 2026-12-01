import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { changed } from "../digitalocean/common.ts";
import type { Providers } from "./Providers.ts";
import { run, ssh } from "./Ssh.ts";

export interface HostReadyProps {
  /** Public address of a freshly created server. */
  host: string;
  user?: string;
  /** Changes when the server is rebuilt, so readiness is checked again. */
  serverId: number;
}

export interface HostReadyAttributes {
  host: string;
  user: string;
  /** Output of `docker version` on the server. */
  dockerVersion: string;
}

/**
 * Waits until a new server accepts SSH and has finished its first-boot setup,
 * and records its SSH host key in `~/.ssh/known_hosts`.
 *
 * The host key is trusted on first use: it is read with `ssh-keyscan` right
 * after the server is created. Destroying the resource removes the entry.
 */
export type HostReady = Resource<"Host.Ready", HostReadyProps, HostReadyAttributes, never, Providers>;
export const HostReady = Resource<HostReady>("Host.Ready");

const knownHosts = () => join(homedir(), ".ssh", "known_hosts");

/** `text` without the entries (and keyscan comments) for `host`. Hashed entries are left alone. */
export const withoutHost = (text: string, host: string): string =>
  text
    .split("\n")
    .filter((line) => {
      if (line.startsWith(`# ${host}:`)) return false;
      const hosts = line.split(" ")[0]?.split(",") ?? [];
      return !hosts.includes(host);
    })
    .join("\n");

/** The host key lines of `ssh-keyscan` output, without its comments. */
export const keyLines = (scan: string): string =>
  scan
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.startsWith("#"))
    .join("\n");

const rewrite = (change: (text: string) => string) =>
  Effect.promise(async () => {
    await mkdir(join(homedir(), ".ssh"), { recursive: true, mode: 0o700 });
    const before = await readFile(knownHosts(), "utf8").catch(() => "");
    const after = change(before);
    if (after !== before) await writeFile(knownHosts(), after, { mode: 0o600 });
  });

const forget = (host: string) => rewrite((text) => withoutHost(text, host));

export const HostReadyProvider = () =>
  Provider.succeed(
    HostReady,
    HostReady.Provider.of({
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, olds }) {
        const next = news as HostReadyProps;
        if (changed(next.host, olds.host) || changed(next.serverId, olds.serverId)) {
          return { action: "replace" } as const;
        }
        return { action: "noop" } as const;
      }),
      reconcile: Effect.fn(function* ({ news, output }) {
        const target = { user: news.user ?? "root", host: news.host };
        if (!output || output.host !== news.host) {
          // sshd comes up a little after the server reports active.
          const keys = yield* run("ssh-keyscan", ["-T", "5", "-t", "ed25519", news.host]).pipe(
            Effect.filterOrFail(
              (out) => out.includes("ssh-ed25519"),
              () => ({ _tag: "CommandError" as const, message: `no SSH host key from ${news.host} yet` }),
            ),
            Effect.retry({ schedule: Schedule.spaced("5 seconds"), times: 36 }),
          );
          // An address can be reused by a new server; drop any stale key first.
          yield* rewrite((text) => {
            const kept = withoutHost(text, news.host);
            return `${kept}${kept === "" || kept.endsWith("\n") ? "" : "\n"}${keyLines(keys)}\n`;
          });
        }
        // First boot installs Docker; `cloud-init status --wait` blocks until it is done.
        yield* ssh(target, "cloud-init status --wait >/dev/null 2>&1; true", { timeoutMs: 600_000 }).pipe(
          Effect.retry({ schedule: Schedule.spaced("5 seconds"), times: 12 }),
        );
        const dockerVersion = yield* ssh(target, "docker version --format '{{.Server.Version}}'").pipe(
          Effect.retry({ schedule: Schedule.spaced("5 seconds"), times: 24 }),
        );
        return { host: news.host, user: target.user, dockerVersion };
      }),
      delete: Effect.fn(function* ({ output }) {
        yield* forget(output.host);
      }),
    }),
  );
