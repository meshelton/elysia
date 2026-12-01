import * as DigitalOcean from "@distilled.cloud/digitalocean";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { changed, ignoreMissing, orUndefinedIfMissing, poll } from "./common.ts";
import type { Providers } from "./Providers.ts";

export interface VpcProps {
  /** Unique in the account; the stack finds its VPC again by this name. */
  name: string;
  region: string;
  /** CIDR range. DigitalOcean picks a free /20 when omitted. */
  ipRange?: string;
  description?: string;
}

export interface VpcAttributes {
  id: string;
  name: string;
  region: string;
  ipRange: string;
}

export type Vpc = Resource<"DigitalOcean.Vpc", VpcProps, VpcAttributes, never, Providers>;
export const Vpc = Resource<Vpc>("DigitalOcean.Vpc");

/** Polling for a VPC delete while its last Droplets finish being destroyed. */
export interface VpcProviderOptions {
  deleteRetryMs?: number;
  deleteRetries?: number;
}

export const VpcProvider = (options: VpcProviderOptions = {}) =>
  Provider.succeed(
    Vpc,
    Vpc.Provider.of({
      stables: ["id", "region", "ipRange"],
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, olds }) {
        // VPC names are unique, so the old one has to go before its replacement.
        const next = news as VpcProps;
        if (
          changed(next.region, olds.region) ||
          (next.ipRange !== undefined && changed(next.ipRange, olds.ipRange))
        ) {
          return { action: "replace", deleteFirst: true } as const;
        }
        return undefined;
      }),
      reconcile: Effect.fn(function* ({ news, output }) {
        let vpc = output
          ? (yield* orUndefinedIfMissing(DigitalOcean.getVpc({ vpc_id: output.id })))?.vpc
          : undefined;
        if (!vpc) {
          // VPC names are unique per account, so a name match is this stack's
          // VPC from a deploy whose state was not saved.
          const all = yield* DigitalOcean.listVpcs({ per_page: 200 });
          vpc = all.vpcs.find((v) => v.name === news.name);
        }
        if (!vpc) {
          vpc = (yield* DigitalOcean.createVpc({
            name: news.name,
            region: news.region,
            ip_range: news.ipRange,
            description: news.description,
          })).vpc;
        }
        if (vpc.name !== news.name || (vpc.description ?? "") !== (news.description ?? "")) {
          vpc = (yield* DigitalOcean.updateVpc({
            vpc_id: vpc.id,
            name: news.name,
            description: news.description ?? "",
          })).vpc;
        }
        return { id: vpc.id, name: vpc.name, region: vpc.region, ipRange: vpc.ip_range };
      }),
      delete: Effect.fn(function* ({ output }) {
        // A VPC cannot be deleted while it has members, and a destroyed
        // Droplet stays a member for a short while. Retry until it is free.
        yield* ignoreMissing(DigitalOcean.deleteVpc({ vpc_id: output.id })).pipe(
          Effect.retry(poll(options.deleteRetryMs ?? 5000, options.deleteRetries ?? 36)),
        );
      }),
    }),
  );
