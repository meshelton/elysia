import * as DigitalOcean from "@distilled.cloud/digitalocean";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { changed, ignoreMissing, orUndefinedIfMissing, poll } from "./common.ts";
import type { Providers } from "./Providers.ts";

export interface DropletProps {
  /** Hostname. With `ownerTag`, it is how the stack finds its Droplet again. */
  name: string;
  region: string;
  /** Size slug, e.g. `s-2vcpu-4gb`. */
  size: string;
  /**
   * Sizes to try, in order, when the region is not offering `size` at the
   * moment. Only looked at when the Droplet is created.
   */
  fallbackSizes?: string[];
  /** Image slug, e.g. `ubuntu-24-04-x64`, or the id of a snapshot (see `MachineImage`). */
  image: string | number;
  /** DigitalOcean SSH key ids installed for root. */
  sshKeyIds: number[];
  vpcId: string;
  /**
   * A tag only this stack uses. A Droplet is only ever looked up by name
   * among Droplets carrying this tag, so other Droplets in the account are
   * never matched.
   */
  ownerTag: string;
  /** cloud-init user data. */
  userData?: string;
}

export interface DropletAttributes {
  id: number;
  name: string;
  publicIp: string;
  privateIp: string;
}

export type Droplet = Resource<"DigitalOcean.Droplet", DropletProps, DropletAttributes, never, Providers>;
export const Droplet = Resource<Droplet>("DigitalOcean.Droplet");

/** The Droplet never became active with both addresses. */
export class DropletNotReady extends Error {
  readonly _tag = "DropletNotReady";
}

const address = (droplet: DigitalOcean.Droplet, type: "public" | "private"): string | undefined =>
  droplet.networks.v4?.find((n) => n.type === type)?.ip_address;

const attributes = (droplet: DigitalOcean.Droplet): DropletAttributes | undefined => {
  const publicIp = address(droplet, "public");
  const privateIp = address(droplet, "private");
  if (droplet.status !== "active" || !publicIp || !privateIp) return undefined;
  return { id: droplet.id, name: droplet.name, publicIp, privateIp };
};

/** DigitalOcean's refusal when a region is out of a size: 422 "Size is not available in this region." */
export const sizeNotOffered = (error: unknown): boolean => /size is not available/i.test(String((error as { message?: unknown })?.message ?? error));

/** Polling intervals; tests shorten them. */
export interface DropletProviderOptions {
  pollMs?: number;
  polls?: number;
}

const REPLACE_ON = [
  "name",
  "region",
  "size",
  "image",
  "vpcId",
  "ownerTag",
  "userData",
  "sshKeyIds",
] as const;

export const DropletProvider = (options: DropletProviderOptions = {}) => {
  const polling = poll(options.pollMs ?? 5000, options.polls ?? 72);

  const get = (id: number) =>
    orUndefinedIfMissing(DigitalOcean.getDroplet({ droplet_id: id })).pipe(
      Effect.map((r) => r?.droplet),
    );

  return Provider.succeed(
    Droplet,
    Droplet.Provider.of({
      stables: ["id"],
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, olds }) {
        // None of these can change on a running Droplet without rebuilding it.
        // The old Droplet goes first: the new one has the same name and tag,
        // and would otherwise be mistaken for it.
        const next = news as DropletProps;
        if (REPLACE_ON.some((field) => changed(next[field], olds[field]))) {
          return { action: "replace", deleteFirst: true } as const;
        }
        return undefined;
      }),
      reconcile: Effect.fn(function* ({ news, output }) {
        let droplet = output ? yield* get(output.id) : undefined;
        if (!droplet) {
          const tagged = yield* DigitalOcean.listDroplets({ tag_name: news.ownerTag, per_page: 200 });
          droplet = tagged.droplets.find((d) => d.name === news.name);
        }
        if (!droplet) {
          const create = (size: string) =>
            DigitalOcean.createDroplet({
              body: {
                name: news.name,
                region: news.region,
                size,
                image: news.image,
                ssh_keys: news.sshKeyIds,
                vpc_uuid: news.vpcId,
                tags: [news.ownerTag],
                user_data: news.userData,
                monitoring: true,
              },
            });
          // A region stops and starts offering a size from one day to the
          // next (docs/DECISIONS.md, D31). Try the equivalents before giving up.
          const created = yield* (news.fallbackSizes ?? []).reduce(
            (attempt, size) =>
              attempt.pipe(Effect.catchIf(sizeNotOffered, () => Effect.logWarning(`trying size ${size} instead`).pipe(Effect.andThen(create(size))))),
            create(news.size),
          );
          droplet = created.droplet;
          if (!droplet) return yield* Effect.die(new Error("DigitalOcean returned no Droplet"));
        }
        const id = droplet.id;
        // Creation is asynchronous: wait for "active" and both addresses.
        return yield* get(id).pipe(
          Effect.flatMap((live) => {
            const attrs = live ? attributes(live) : undefined;
            return attrs
              ? Effect.succeed(attrs)
              : Effect.fail(new DropletNotReady(`Droplet ${id} is not active yet`));
          }),
          Effect.retry({ ...polling, while: (error) => error instanceof DropletNotReady }),
        );
      }),
      delete: Effect.fn(function* ({ output, olds }) {
        yield* ignoreMissing(DigitalOcean.dropletsDestroy({ droplet_id: output.id }));
        // Wait until it is gone, so the VPC and firewall can be deleted next.
        yield* get(output.id).pipe(
          Effect.flatMap((live) =>
            live ? Effect.fail(new DropletNotReady(`Droplet ${output.id} still exists`)) : Effect.void,
          ),
          Effect.retry({ ...polling, while: (error) => error instanceof DropletNotReady }),
        );
        // DigitalOcean created the owner tag with the first Droplet and keeps
        // it forever. Remove it once nothing carries it.
        const tagged = yield* DigitalOcean.listDroplets({ tag_name: olds.ownerTag, per_page: 1 });
        if (tagged.droplets.length === 0) {
          yield* ignoreMissing(DigitalOcean.deleteTag({ tag_id: olds.ownerTag }));
        }
      }),
    }),
  );
};
