/**
 * The clip renderer (docs/DECISIONS.md D22, D33): a container registry, the
 * renderer's image in it, and a MicroVM created from that image. The API is
 * given the MicroVM's address and a token that can call it and nothing else.
 *
 * What the proof found (docs/spikes/microvm-renderer.md), and so what is
 * fixed here:
 *
 * - MicroVMs exist only in MKC1. The registry is put there too.
 * - 4 vCPUs (8 GiB): 27 seconds for a 30-second 1080p60 clip.
 * - An idle timeout of one minute. Shorter ones pause the MicroVM in the
 *   middle of a render; longer ones only cost more.
 * - 1500 MB of memory held warm (`RENDER_WARM_MB`), worth 5 to 10 seconds a clip.
 * - A MicroVM cannot be changed in place: a new image or setting replaces it,
 *   and with it its address and token, which the API service then picks up.
 */
import * as Docker from "@alchemy.run/docker";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as DO from "./digitalocean/index.ts";
import type { HostsShape } from "./Hosts.ts";

/** The repository root: the image's build context. */
const repository = fileURLToPath(new URL("../..", import.meta.url));

/** Everything Dockerfile.renderer puts in the image, as paths from the repository root. */
export const RENDERER_SOURCES = [
  "Dockerfile.renderer",
  "apps/renderer/package.json",
  "apps/renderer/src",
  "packages/clipper/package.json",
  "packages/clipper/src",
] as const;

/** The file itself, or every file under the directory. */
const filesAt = (path: string): Array<string> =>
  statSync(path).isDirectory() ? readdirSync(path).flatMap((name) => filesAt(join(path, name))) : [path];

/**
 * A short name for the contents of the renderer's image: the same sources
 * give the same tag, and any change to them gives another.
 *
 * The tag has to be known before anything is built. A MicroVM is replaced
 * when its image reference changes, and that is decided while the deploy is
 * planned; a tag that only exists after the build would be seen too late and
 * the MicroVM would keep running the old image.
 */
export const rendererTag = (root: string = repository): string => {
  const hash = createHash("sha256");
  const files = RENDERER_SOURCES.flatMap((source) => filesAt(join(root, source))).sort();
  for (const file of files) {
    hash.update(relative(root, file).split(sep).join("/"));
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
};

/**
 * The registry's name. Registry names are shared by everyone at DigitalOcean,
 * so the stack's prefix alone could be taken; a few characters made from the
 * site's domain set it apart. It is worked out here, not generated at deploy
 * time, so the image reference is known while the deploy is planned.
 */
export const registryName = (prefix: string, domain: string): string =>
  `${prefix}-${createHash("sha256").update(domain).digest("hex").slice(0, 6)}`;

/** What the renderer's container is started with. No secrets: the MicroVM's endpoint checks callers. */
export const rendererEnvironment = (warmMegabytes: number): Record<string, string> => ({
  PORT: "8080",
  RENDER_WARM_MB: String(warmMegabytes),
});

export interface RendererShape {
  /** `https://<id>.<region>.microvm.ondigitalocean.com`. */
  readonly url: Output.Output<string>;
  /** Calls this MicroVM's endpoint and nothing else. */
  readonly token: Output.Output<Redacted.Redacted<string>>;
}

export const deployRenderer = Effect.fn(function* (hosts: HostsShape) {
  const { settings, prefix } = hosts;
  const tag = rendererTag();

  const registry = yield* DO.ContainerRegistry("RendererRegistry", {
    name: registryName(prefix, settings.domain),
    region: settings.rendererRegion,
    tier: "starter",
  });
  const target = { registry: `${DO.REGISTRY_SERVER}/${registryName(prefix, settings.domain)}`, repository: "renderer", tag };

  // Built on this machine, not on the app server: the app server has neither
  // the registry's credentials nor cores to spare, and the image is small.
  const built = yield* Docker.Image("RendererImage", {
    context: "default",
    name: `${prefix}-renderer`,
    tag,
    build: { context: repository, dockerfile: "Dockerfile.renderer", platform: "linux/amd64" },
  });
  const image = yield* DO.RegistryImage("RendererRegistryImage", {
    // From the registry resource, so the push waits for the registry to exist.
    registry: registry.prefix,
    repository: target.repository,
    tag,
    source: built.imageRef,
    sourceId: built.imageId,
  });

  const vm = yield* DO.MicroVm("Renderer", {
    name: `${prefix}-renderer`,
    region: settings.rendererRegion,
    cpus: settings.rendererCpus,
    // Spelled out rather than taken from the push, so a change of tag is
    // known while planning and replaces the MicroVM (see `rendererTag`).
    image: DO.registryRef(target),
    // Only here to make the MicroVM wait for the push.
    after: image.imageRef,
    httpPort: 8080,
    idleTimeout: settings.rendererIdleTimeout,
    environment: rendererEnvironment(settings.rendererWarmMegabytes),
    ownerTag: `${prefix}-renderer`,
  });

  return { url: vm.url, token: vm.accessToken } satisfies RendererShape;
});
