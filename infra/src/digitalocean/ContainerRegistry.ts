import * as DigitalOcean from "@distilled.cloud/digitalocean";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { changed, ignoreMissing, orUndefinedIfMissing } from "./common.ts";
import type { Providers } from "./Providers.ts";

/**
 * A DigitalOcean container registry: where the renderer's image lives, so a
 * MicroVM can be created from it (docs/spikes/microvm-renderer.md). The
 * image stays private, and a MicroVM in the same account pulls it with no
 * credentials of its own.
 */
export interface ContainerRegistryProps {
  /** Unique across all of DigitalOcean: lower-case letters, digits and `-`, at most 63 characters. */
  name: string;
  /** Where the images are stored, e.g. `mkc1`. */
  region: string;
  /** `starter` is free: one repository and 500 MiB. */
  tier?: "starter" | "basic" | "professional";
}

export interface ContainerRegistryAttributes {
  name: string;
  region: string;
  /** The host images are pushed to and pulled from. */
  server: string;
  /** `<server>/<name>`: what an image reference starts with. */
  prefix: string;
}

export type ContainerRegistry = Resource<
  "DigitalOcean.ContainerRegistry",
  ContainerRegistryProps,
  ContainerRegistryAttributes,
  never,
  Providers
>;
export const ContainerRegistry = Resource<ContainerRegistry>("DigitalOcean.ContainerRegistry");

/** Every DigitalOcean registry is served from this one host; the registry's name is the first path segment. */
export const REGISTRY_SERVER = "registry.digitalocean.com";

export const ContainerRegistryProvider = () =>
  Provider.succeed(
    ContainerRegistry,
    ContainerRegistry.Provider.of({
      stables: ["name", "server", "prefix"],
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, olds }) {
        const next = news as ContainerRegistryProps;
        // A registry cannot be renamed or moved. A new one starts empty, and
        // the image is pushed again.
        if (changed(next.name, olds.name) || changed(next.region, olds.region)) {
          return { action: "replace", deleteFirst: true } as const;
        }
        return undefined;
      }),
      reconcile: Effect.fn(function* ({ news }) {
        // Names are global, so one that already exists under this name in
        // this account is ours: left by a deploy whose state was not saved.
        const live = yield* orUndefinedIfMissing(DigitalOcean.getRegistry({ registry_name: news.name }));
        const registry =
          live?.registry ??
          (yield* DigitalOcean.createRegistry({
            name: news.name,
            region: news.region,
            subscription_tier_slug: news.tier ?? "starter",
          })).registry;
        return {
          name: registry.name,
          region: registry.region ?? news.region,
          server: REGISTRY_SERVER,
          prefix: `${REGISTRY_SERVER}/${registry.name}`,
        };
      }),
      delete: Effect.fn(function* ({ output }) {
        // Deletes every image in it.
        yield* ignoreMissing(DigitalOcean.deleteRegistry({ registry_name: output.name }));
      }),
    }),
  );
