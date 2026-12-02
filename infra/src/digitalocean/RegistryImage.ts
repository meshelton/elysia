import * as DigitalOcean from "@distilled.cloud/digitalocean";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changed } from "./common.ts";
import { REGISTRY_SERVER } from "./ContainerRegistry.ts";
import type { Providers } from "./Providers.ts";

/**
 * An image in the account's container registry, pushed from the local Docker
 * engine where `Docker.Image` built it.
 *
 * The registry takes a DigitalOcean API token as both user name and password.
 * The token is read from the stack's credentials when the push runs and
 * handed to Docker in a throwaway configuration directory, so it is never a
 * prop, never in the stack's state and never on a command line.
 */
export interface RegistryImageProps {
  /** `registry.digitalocean.com/<registry name>`, from the `ContainerRegistry`. */
  registry: string;
  /** The image's name inside the registry. The free tier holds one. */
  repository: string;
  /** A new tag is a new image as far as a MicroVM is concerned, so it should change with the contents. */
  tag: string;
  /** The image on the local engine, as `Docker.Image` reports it (`imageRef`). */
  source: string;
  /** The local image's id. A change pushes again. */
  sourceId?: string;
}

export interface RegistryImageAttributes {
  /** `<registry>/<repository>:<tag>`: what a MicroVM is created from. */
  imageRef: string;
  sourceId: string | undefined;
}

export type RegistryImage = Resource<"DigitalOcean.RegistryImage", RegistryImageProps, RegistryImageAttributes, never, Providers>;
export const RegistryImage = Resource<RegistryImage>("DigitalOcean.RegistryImage");

/** The image could not be tagged or pushed. Carries Docker's last line, never the token. */
export class RegistryPushFailed extends Error {
  readonly _tag = "RegistryPushFailed";
}

/** Runs the Docker CLI on the local engine. Rejects when it exits non-zero. */
export type DockerRunner = (args: ReadonlyArray<string>, env?: Record<string, string>) => Promise<void>;

export interface RegistryImageProviderOptions {
  /** Replaces the Docker CLI, for tests. */
  docker?: DockerRunner;
}

const dockerCli: DockerRunner = (args, env) =>
  new Promise((resolve, reject) => {
    // Always the local engine, never a server a deploy may have left selected.
    execFile("docker", ["--context", "default", ...args], { env: { ...process.env, ...env }, maxBuffer: 16 * 1024 * 1024 }, (error, _out, stderr) =>
      error ? reject(new Error(`docker ${args[0]} failed: ${stderr.trim().split("\n").at(-1) ?? error.message}`)) : resolve(),
    );
  });

/** The image reference in the registry. */
export const registryRef = (props: Pick<RegistryImageProps, "registry" | "repository" | "tag">): string =>
  `${props.registry}/${props.repository}:${props.tag}`;

/** The Docker configuration file that signs in to the registry with an API token. */
export const dockerConfigFor = (token: string): string =>
  JSON.stringify({ auths: { [REGISTRY_SERVER]: { auth: Buffer.from(`${token}:${token}`).toString("base64") } } });

const FIELDS = ["registry", "repository", "tag", "source", "sourceId"] as const;

export const RegistryImageProvider = (options: RegistryImageProviderOptions = {}) => {
  const docker = options.docker ?? dockerCli;
  return Provider.succeed(
    RegistryImage,
    RegistryImage.Provider.of({
      stables: [],
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, olds, output }) {
        if (!output) return undefined;
        const next = news as RegistryImageProps;
        // A prop that is not known yet comes from an image about to be rebuilt: push.
        if (FIELDS.some((field) => !isResolved(next[field]) || changed(next[field], olds[field]))) {
          return { action: "update" } as const;
        }
        return { action: "noop" } as const;
      }),
      reconcile: Effect.fn(function* ({ news }) {
        const credentials = yield* yield* DigitalOcean.Credentials;
        const target = registryRef(news);
        yield* Effect.acquireUseRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "sc-registry-"))),
          (directory) =>
            Effect.tryPromise({
              try: async () => {
                await docker(["tag", news.source, target]);
                await writeFile(join(directory, "config.json"), dockerConfigFor(Redacted.value(credentials.apiKey)), { mode: 0o600 });
                // Layers the registry already has are not sent again.
                await docker(["push", target], { DOCKER_CONFIG: directory });
              },
              catch: (cause) => new RegistryPushFailed(cause instanceof Error ? cause.message : String(cause)),
            }),
          (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
        );
        return { imageRef: target, sourceId: news.sourceId };
      }),
      // The image goes with its registry. Older tags stay until then: on the
      // free tier they share their big layers (Node and ffmpeg) with the
      // current one, so they cost almost nothing.
      delete: () => Effect.void,
    }),
  );
};
