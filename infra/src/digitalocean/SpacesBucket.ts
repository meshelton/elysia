import * as S3 from "@distilled.cloud/s3";
import { Credentials as S3Credentials } from "@distilled.cloud/s3/Credentials";
import { Endpoint } from "@distilled.cloud/s3/Endpoint";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import { changed } from "./common.ts";
import type { Providers } from "./Providers.ts";

export interface SpacesBucketProps {
  /** Globally unique within the region. */
  name: string;
  /** Spaces region, e.g. `nyc3`. */
  region: string;
  /** A Spaces key allowed to create and delete buckets. */
  accessKey: string;
  secretKey: Redacted.Redacted<string>;
  /**
   * Delete every object when the bucket is destroyed. Off by default: a
   * bucket with objects in it then refuses to be destroyed.
   */
  emptyOnDestroy?: boolean;
}

export interface SpacesBucketAttributes {
  name: string;
  region: string;
  /** The S3 endpoint, e.g. `https://nyc3.digitaloceanspaces.com`. */
  endpoint: string;
}

/** A DigitalOcean Spaces bucket, managed over the S3 API. */
export type SpacesBucket = Resource<"DigitalOcean.SpacesBucket", SpacesBucketProps, SpacesBucketAttributes, never, Providers>;
export const SpacesBucket = Resource<SpacesBucket>("DigitalOcean.SpacesBucket");

export const endpointFor = (region: string) => `https://${region}.digitaloceanspaces.com`;

const isTag = (tags: string[]) => (error: unknown) =>
  typeof error === "object" && error !== null && tags.includes((error as { _tag?: string })._tag ?? "");

/** Run S3 calls against one region with one key. */
const withKey =
  (props: { region: string; accessKey: string; secretKey: Redacted.Redacted<string> }) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(
        S3Credentials,
        Effect.succeed({
          accessKeyId: Redacted.make(props.accessKey),
          secretAccessKey: props.secretKey,
          sessionToken: undefined,
          // Spaces accepts any region in the signature; the endpoint picks the region.
          region: "us-east-1",
        }),
      ),
      Effect.provideService(Endpoint, Effect.succeed(endpointFor(props.region))),
    );

/** Delete every object in the bucket, a page at a time. */
const empty = (bucket: string): Effect.Effect<void, unknown, any> =>
  Effect.gen(function* () {
    const page = yield* S3.listObjectsV2({ Bucket: bucket, MaxKeys: 1000 });
    const keys = (page.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
    if (keys.length === 0) return;
    yield* S3.deleteObjects({ Bucket: bucket, Delete: { Objects: keys, Quiet: true } });
    yield* empty(bucket);
  });

export const SpacesBucketProvider = () =>
  Provider.succeed(
    SpacesBucket,
    SpacesBucket.Provider.of({
      stables: ["name", "region", "endpoint"],
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, olds }) {
        const next = news as SpacesBucketProps;
        if (changed(next.name, olds.name) || changed(next.region, olds.region)) {
          return { action: "replace" } as const;
        }
        return undefined;
      }),
      reconcile: Effect.fn(function* ({ news }) {
        const run = withKey(news);
        const exists = yield* run(S3.headBucket({ Bucket: news.name })).pipe(
          Effect.as(true),
          Effect.catchIf(isTag(["NotFound", "NoSuchBucket"]), () => Effect.succeed(false)),
          // A key made a moment ago takes a few seconds to be accepted.
          Effect.retry({ schedule: Schedule.spaced("3 seconds"), times: 10 }),
        );
        if (!exists) {
          yield* run(S3.createBucket({ Bucket: news.name })).pipe(
            Effect.catchIf(isTag(["BucketAlreadyOwnedByYou"]), () => Effect.void),
          );
        }
        return { name: news.name, region: news.region, endpoint: endpointFor(news.region) };
      }),
      delete: Effect.fn(function* ({ output, olds }) {
        const run = withKey({ ...olds, region: output.region });
        if (olds.emptyOnDestroy) {
          yield* run(empty(output.name)).pipe(
            Effect.catchIf(isTag(["NoSuchBucket", "NotFound"]), () => Effect.void),
            Effect.orDie,
          );
        }
        yield* run(S3.deleteBucket({ Bucket: output.name })).pipe(
          Effect.catchIf(isTag(["NoSuchBucket", "NotFound"]), () => Effect.void),
        );
      }),
    }),
  );
