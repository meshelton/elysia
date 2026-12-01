import * as DigitalOcean from "@distilled.cloud/digitalocean";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { changed, ignoreMissing, orUndefinedIfMissing } from "./common.ts";
import type { Providers } from "./Providers.ts";

export interface SpacesKeyProps {
  name: string;
  /**
   * What the key may do. An empty `bucket` with `fullaccess` covers every
   * bucket, which is what creating a bucket needs.
   */
  grants: Array<{ bucket: string; permission: "read" | "readwrite" | "fullaccess" }>;
}

export interface SpacesKeyAttributes {
  name: string;
  accessKey: string;
  /** Only returned when the key is created, so it is kept in the stack's state. */
  secretKey: Redacted.Redacted<string>;
}

/** An access key for Spaces' S3 API. */
export type SpacesKey = Resource<"DigitalOcean.SpacesKey", SpacesKeyProps, SpacesKeyAttributes, never, Providers>;
export const SpacesKey = Resource<SpacesKey>("DigitalOcean.SpacesKey");

export const SpacesKeyProvider = () =>
  Provider.succeed(
    SpacesKey,
    SpacesKey.Provider.of({
      stables: ["accessKey", "secretKey"],
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, olds }) {
        const next = news as SpacesKeyProps;
        // A key's secret cannot be read back, so any change makes a new key.
        if (changed(next.name, olds.name) || changed(next.grants, olds.grants)) {
          return { action: "replace" } as const;
        }
        return { action: "noop" } as const;
      }),
      reconcile: Effect.fn(function* ({ news, output }) {
        const live = output
          ? yield* orUndefinedIfMissing(DigitalOcean.getSpacesKey({ access_key: output.accessKey }))
          : undefined;
        if (output && live) return output;
        const { key } = yield* DigitalOcean.createSpacesKey({ name: news.name, grants: news.grants });
        return {
          name: key.name,
          accessKey: key.access_key,
          secretKey: typeof key.secret_key === "string" ? Redacted.make(key.secret_key) : key.secret_key,
        };
      }),
      delete: Effect.fn(function* ({ output }) {
        yield* ignoreMissing(DigitalOcean.deleteSpacesKey({ access_key: output.accessKey }));
      }),
    }),
  );
