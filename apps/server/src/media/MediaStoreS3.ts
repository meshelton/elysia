/**
 * The media store on an S3-compatible bucket. In production that is
 * DigitalOcean Spaces; the tests run it against MinIO.
 *
 * Choices a reader should know about:
 *
 * - `urlFor` asks the bucket whether the object exists (one HEAD request)
 *   before signing, and fails if it does not. Signing alone needs no network
 *   call and would hand back a link that answers 404 later, inside a video
 *   player or an ffmpeg run, where the cause is much harder to see. This is
 *   also what `MediaStoreLocal` does.
 * - Links are presigned GET requests. The signature does not cover a `Range`
 *   header, so browsers and ffmpeg can read byte ranges through them.
 * - `uploadUrlFor` makes a presigned PUT: whoever holds the link can write
 *   that one object until it expires, and nothing else.
 * - `putFile` reads the file as a stream and uploads it in parts, so a
 *   multi-gigabyte recording never sits in memory.
 * - Addressing is path-style (`https://endpoint/bucket/key`), which the S3
 *   client uses whenever a custom endpoint is given.
 */
import * as S3 from "@distilled.cloud/s3";
import { Credentials } from "@distilled.cloud/s3/Credentials";
import { Endpoint } from "@distilled.cloud/s3/Endpoint";
import { presignRequest } from "@distilled.cloud/s3/Presign";
import { upload } from "@distilled.cloud/s3/Upload";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { MediaStore, MediaStoreError, type MediaObject, type MediaStoreShape } from "../services/MediaStore.ts";

export interface MediaStoreS3Config {
  /** The S3 endpoint without the bucket, e.g. `https://nyc3.digitaloceanspaces.com`. */
  readonly endpoint: string;
  /** The region named in request signatures, e.g. `nyc3` (MinIO: `us-east-1`). */
  readonly region: string;
  readonly bucket: string;
  readonly accessKey: string;
  readonly secretKey: string | Redacted.Redacted<string>;
  /** Objects asked for per listing request. S3 allows at most 1000, the default. Tests lower it. */
  readonly listPageSize?: number;
  /** Bytes per uploaded part. S3 requires at least 5 MiB, the default. */
  readonly partSizeBytes?: number;
}

/** How long a link works when the caller does not say. */
export const DEFAULT_LINK_SECONDS = 3600;
/** S3 returns at most this many objects per listing and deletes at most this many per request. */
export const S3_BATCH_LIMIT = 1000;

/**
 * The Content-Disposition value that makes a browser save the file as
 * `fileName`. It carries the name twice: a plain ASCII one for old clients,
 * and the exact name in UTF-8 (RFC 6266), which current browsers prefer.
 */
export const contentDispositionFor = (fileName: string): string => {
  // Quotes and backslashes would end the quoted string early; control
  // characters and non-ASCII are not allowed in it at all.
  const ascii = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  // encodeURIComponent leaves ' ( ) * unescaped, which RFC 5987 does not allow here.
  const utf8 = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
};

/** Split a list into runs of at most `size`. */
export const chunksOf = <A>(items: ReadonlyArray<A>, size: number): Array<ReadonlyArray<A>> => {
  const chunks: Array<ReadonlyArray<A>> = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
};

/** One line saying what was being done and what the bucket or the client answered. */
const describeFailure = (action: string, cause: unknown): string => {
  const tag = typeof cause === "object" && cause !== null && "_tag" in cause ? String(cause._tag) : undefined;
  const text = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  return [action, tag, text].filter((part) => part !== undefined && part !== "").join(": ");
};

type S3Services = Credentials | Endpoint | HttpClient.HttpClient;

export const makeMediaStoreS3 = (config: MediaStoreS3Config): Effect.Effect<MediaStoreShape, never, S3Services> =>
  Effect.gen(function* () {
    // Captured once so the returned functions need nothing from their callers.
    const services = yield* Effect.context<S3Services>();
    const Bucket = config.bucket;
    const pageSize = Math.min(Math.max(1, Math.floor(config.listPageSize ?? S3_BATCH_LIMIT)), S3_BATCH_LIMIT);

    /** Run S3 calls with this store's key and endpoint; any failure becomes a MediaStoreError. */
    const run = <A, E>(action: string, effect: Effect.Effect<A, E, S3Services>) =>
      effect.pipe(
        Effect.provide(services),
        Effect.mapError((cause) =>
          cause instanceof MediaStoreError ? cause : new MediaStoreError({ message: describeFailure(action, cause) }),
        ),
      );
    const fail = (message: string) => Effect.fail(new MediaStoreError({ message }));

    const listAll = (prefix: string) =>
      Effect.gen(function* () {
        const found: MediaObject[] = [];
        let token: string | undefined;
        do {
          const page = yield* S3.listObjectsV2({ Bucket, Prefix: prefix, MaxKeys: pageSize, ContinuationToken: token });
          for (const object of page.Contents ?? []) {
            if (object.Key !== undefined) found.push({ key: object.Key, sizeBytes: Number(object.Size ?? 0) });
          }
          // A truncated page without a token would loop forever; treat it as the end.
          token = page.IsTruncated ? page.NextContinuationToken : undefined;
        } while (token !== undefined);
        return found;
      });

    const urlFor: MediaStoreShape["urlFor"] = (key, options) =>
      run(
        `link to ${key}`,
        Effect.gen(function* () {
          // See the note at the top of the file: a missing object fails here, not in the player.
          yield* S3.headObject({ Bucket, Key: key }).pipe(
            Effect.catchIf(
              (error) => error._tag === "NotFound",
              () => fail(`no such object: ${key}`),
            ),
          );
          const signed = yield* presignRequest(
            S3.getObject,
            {
              Bucket,
              Key: key,
              ...(options?.downloadAs === undefined
                ? {}
                : { ResponseContentDisposition: contentDispositionFor(options.downloadAs) }),
            },
            { expiresIn: options?.expiresInSeconds ?? DEFAULT_LINK_SECONDS },
          );
          return signed.url;
        }),
      );

    const uploadUrlFor: MediaStoreShape["uploadUrlFor"] = (key, options) =>
      run(
        `upload link for ${key}`,
        Effect.gen(function* () {
          // A presigned PUT. The content type is signed in, so the uploader
          // must send exactly it; the body's length is whatever is sent.
          const signed = yield* presignRequest(
            S3.putObject,
            { Bucket, Key: key, ...(options?.contentType === undefined ? {} : { ContentType: options.contentType }) },
            { expiresIn: options?.expiresInSeconds ?? DEFAULT_LINK_SECONDS },
          );
          return { url: signed.url, headers: signed.headers };
        }),
      );

    const putFile: MediaStoreShape["putFile"] = (key, path, options) =>
      run(
        `upload ${path} to ${key}`,
        Effect.gen(function* () {
          // Also fails early, with the path in the message, when the file is missing.
          const info = yield* Effect.tryPromise(() => stat(path));
          if (!info.isFile()) return yield* fail(`not a file: ${path}`);
          yield* upload(
            {
              Bucket,
              Key: key,
              ContentType: options?.contentType,
              // Opened only when the upload starts reading. The upload cuts
              // the stream into parts and holds a few parts at a time.
              Body: Stream.fromReadableStream<Uint8Array, unknown>({
                evaluate: () => Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>,
                onError: (cause) => cause,
              }),
            },
            config.partSizeBytes === undefined ? undefined : { partSize: config.partSizeBytes },
          );
          return { key, sizeBytes: info.size };
        }),
      );

    const list: MediaStoreShape["list"] = (prefix) =>
      run(
        `list ${prefix}`,
        // S3 lists in byte order of the key already; sorting keeps that a promise of ours, not the server's.
        Effect.map(listAll(prefix), (objects) => objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))),
      );

    const deletePrefix: MediaStoreShape["deletePrefix"] = (prefix) =>
      // An empty prefix matches every object in the bucket.
      prefix === ""
        ? fail("refusing to delete the whole store")
        : run(
            `delete ${prefix}`,
            Effect.gen(function* () {
              // List everything first, then delete: deleting while paging
              // would shift the pages under the continuation token.
              const objects = yield* listAll(prefix);
              for (const batch of chunksOf(objects, S3_BATCH_LIMIT)) {
                const result = yield* S3.deleteObjects({
                  Bucket,
                  Delete: { Objects: batch.map((object) => ({ Key: object.key })), Quiet: true },
                });
                // The request as a whole succeeds even when single objects could not be deleted.
                const errors = result.Errors ?? [];
                if (errors.length > 0) {
                  const first = errors[0]!;
                  return yield* fail(
                    `could not delete ${errors.length} object(s) under ${prefix}, first: ${first.Key} (${first.Code}: ${first.Message})`,
                  );
                }
              }
            }),
          );

    return { urlFor, uploadUrlFor, putFile, list, deletePrefix };
  });

/** The `MediaStore` on one bucket, reached with one access key. */
export const MediaStoreS3 = (config: MediaStoreS3Config): Layer.Layer<MediaStore> =>
  Layer.effect(MediaStore, makeMediaStoreS3(config)).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          Credentials,
          Effect.succeed({
            accessKeyId: Redacted.make(config.accessKey),
            secretAccessKey: typeof config.secretKey === "string" ? Redacted.make(config.secretKey) : config.secretKey,
            sessionToken: undefined,
            region: config.region,
          }),
        ),
        Layer.succeed(Endpoint, Effect.succeed(config.endpoint)),
        FetchHttpClient.layer,
      ),
    ),
  );
