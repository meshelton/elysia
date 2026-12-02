/**
 * MediaStoreS3 against a real S3-compatible server: a throwaway MinIO
 * container on the local Docker engine, started here and removed afterwards.
 */
import * as S3 from "@distilled.cloud/s3";
import { Credentials } from "@distilled.cloud/s3/Credentials";
import { Endpoint } from "@distilled.cloud/s3/Endpoint";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Redacted from "effect/Redacted";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chunksOf, contentDispositionFor, MediaStoreS3, type MediaStoreS3Config } from "../src/media/MediaStoreS3.ts";
import { MediaStore, mediaKeys, type MediaStoreShape } from "../src/services/MediaStore.ts";

// MinIO's own images were withdrawn from Docker Hub and Quay; this is the
// maintained community build of the same server, pinned to one release.
const IMAGE = "pgsty/minio:RELEASE.2026-08-04T00-00-00Z";
const BUCKET = "media-test";

const docker = (...args: string[]) =>
  // The local engine, never a remote server a deploy may have left selected.
  execFileSync("docker", ["--context", "default", ...args], { encoding: "utf8" }).trim();

const containerName = `smash-clips-minio-${randomBytes(4).toString("hex")}`;
// Made up for each run, so no credential is written anywhere.
const accessKey = `test${randomBytes(6).toString("hex")}`;
const secretKey = randomBytes(18).toString("hex");
const scratch = mkdtempSync(join(tmpdir(), "media-s3-"));
let config: MediaStoreS3Config;
let store: MediaStoreShape;

const storeWith = (overrides: Partial<MediaStoreS3Config>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* MediaStore;
    }).pipe(Effect.provide(MediaStoreS3({ ...config, ...overrides }))),
  );

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
/** The error message of an effect that must fail. */
const failure = async (effect: Effect.Effect<unknown, { readonly message: string }>) => {
  const result = await Effect.runPromise(Effect.result(effect));
  if (result._tag !== "Failure") throw new Error("expected a failure");
  return result.failure.message;
};

const fileWith = (name: string, content: string | Uint8Array) => {
  const path = join(scratch, name);
  writeFileSync(path, content);
  return path;
};
const keysUnder = async (prefix: string) => (await run(store.list(prefix))).map((object) => object.key);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  docker(
    "run", "--rm", "-d", "--name", containerName,
    "-e", `MINIO_ROOT_USER=${accessKey}`,
    "-e", `MINIO_ROOT_PASSWORD=${secretKey}`,
    // Port 0 on the host side: Docker picks a free one.
    "-p", "127.0.0.1::9000",
    IMAGE, "server", "/data",
  );
  const port = docker("port", containerName, "9000/tcp").split("\n")[0]!.split(":").pop();
  const endpoint = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    const ready = await fetch(`${endpoint}/minio/health/live`).then((response) => response.ok, () => false);
    if (ready) break;
    if (Date.now() > deadline) throw new Error("MinIO did not start within 60 seconds");
    await sleep(200);
  }
  config = { endpoint, region: "us-east-1", bucket: BUCKET, accessKey, secretKey };
  await run(
    S3.createBucket({ Bucket: BUCKET }).pipe(
      Effect.provideService(
        Credentials,
        Effect.succeed({
          accessKeyId: Redacted.make(accessKey),
          secretAccessKey: Redacted.make(secretKey),
          sessionToken: undefined,
          region: "us-east-1",
        }),
      ),
      Effect.provideService(Endpoint, Effect.succeed(endpoint)),
      Effect.provide(FetchHttpClient.layer),
    ),
  );
  store = await storeWith({});
}, 120_000);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
  try {
    docker("rm", "-f", containerName);
  } catch {
    // Never started, or already gone.
  }
});

describe("links", () => {
  it("stores a file, lists it with its size, and serves it whole or by byte range", async () => {
    const key = mediaKeys.original("links", "t1", "mp4");
    const put = await run(store.putFile(key, fileWith("small.bin", "0123456789"), { contentType: "video/mp4" }));
    expect(put).toEqual({ key: "sessions/links/original/t1.mp4", sizeBytes: 10 });
    expect(await run(store.list(mediaKeys.session("links")))).toEqual([{ key, sizeBytes: 10 }]);

    const url = await run(store.urlFor(key));
    // Path-style: the bucket is in the path, not the host name.
    expect(url.startsWith(`${config.endpoint}/${BUCKET}/sessions/links/original/t1.mp4?`)).toBe(true);
    // One hour unless the caller says otherwise.
    expect(new URL(url).searchParams.get("X-Amz-Expires")).toBe("3600");

    const whole = await fetch(url);
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toBe("video/mp4");
    expect(whole.headers.get("content-disposition")).toBeNull();
    expect(await whole.text()).toBe("0123456789");

    const ranged = await fetch(url, { headers: { Range: "bytes=2-5" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await ranged.text()).toBe("2345");
  });

  it("gives a link that stops working once it expires", async () => {
    const key = mediaKeys.original("expiry", "t1", "mp4");
    await run(store.putFile(key, fileWith("expiry.bin", "short-lived")));
    const url = await run(store.urlFor(key, { expiresInSeconds: 2 }));
    expect((await fetch(url)).status).toBe(200);
    await sleep(3500);
    const late = await fetch(url);
    expect(late.status).toBe(403);
    expect(await late.text()).not.toContain("short-lived");
  });

  it("gives an upload link that takes one PUT of that object, with the signed content type only", async () => {
    const key = mediaKeys.clip("uploaded", "clip");
    const link = await run(store.uploadUrlFor(key, { contentType: "video/mp4", expiresInSeconds: 60 }));
    expect(link.headers).toEqual({ "content-type": "video/mp4" });
    // The secret key is nowhere in the link.
    expect(link.url).not.toContain(secretKey);

    const refused = await fetch(link.url, { method: "PUT", headers: { "content-type": "text/plain" }, body: "nope" });
    expect(refused.status).toBe(403);
    expect(await keysUnder(mediaKeys.clipFolder("uploaded"))).toEqual([]);

    const taken = await fetch(link.url, { method: "PUT", headers: link.headers, body: "clip-bytes" });
    expect(taken.status).toBe(200);
    expect(await run(store.list(mediaKeys.clipFolder("uploaded")))).toEqual([{ key, sizeBytes: 10 }]);
    expect(await (await fetch(await run(store.urlFor(key)))).text()).toBe("clip-bytes");

    // It writes that object and nothing else, and it cannot be read with.
    const elsewhere = link.url.replace("clip.mp4", "other.mp4");
    expect((await fetch(elsewhere, { method: "PUT", headers: link.headers, body: "x" })).status).toBe(403);
    expect((await fetch(link.url)).ok).toBe(false);
  });

  it("makes the browser download the file under the given name", async () => {
    const key = mediaKeys.clip("c1", "clip");
    await run(store.putFile(key, fileWith("clip.bin", "clip-bytes")));
    const response = await fetch(await run(store.urlFor(key, { downloadAs: 'Friday "finals" – é.mp4' })));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe(
      `attachment; filename="Friday _finals_ _ _.mp4"; filename*=UTF-8''Friday%20%22finals%22%20%E2%80%93%20%C3%A9.mp4`,
    );
    expect(await response.text()).toBe("clip-bytes");
  });

  it("fails for a key that is not in the bucket, without handing out a link", async () => {
    // The documented choice: checked eagerly, like MediaStoreLocal.
    expect(await failure(store.urlFor("sessions/none/original/x.mp4"))).toContain(
      "no such object: sessions/none/original/x.mp4",
    );
  });

  it("fails with the wrong secret key instead of signing a useless link", async () => {
    const wrong = await storeWith({ secretKey: "not-the-secret" });
    const key = mediaKeys.original("links", "t1", "mp4");
    expect(await failure(wrong.urlFor(key))).toContain(`link to ${key}`);
  });
});

describe("uploads", () => {
  it("uploads a file too large for one request in several parts, byte for byte", async () => {
    // 20 MB at the smallest part size S3 allows (5 MiB) is four parts.
    const bytes = randomBytes(20_000_000);
    const key = mediaKeys.original("large", "t1", "mkv");
    const put = await run(store.putFile(key, fileWith("large.bin", bytes)));
    expect(put).toEqual({ key, sizeBytes: 20_000_000 });
    expect(await run(store.list(mediaKeys.session("large")))).toEqual([{ key, sizeBytes: 20_000_000 }]);

    const response = await fetch(await run(store.urlFor(key)));
    // A multipart object's ETag ends with the number of parts.
    expect(response.headers.get("etag")).toMatch(/-4"$/);
    const downloaded = new Uint8Array(await response.arrayBuffer());
    const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
    expect(downloaded.byteLength).toBe(20_000_000);
    expect(sha256(downloaded)).toBe(sha256(bytes));

    // A range that crosses a part boundary (5 MiB = 5,242,880 bytes).
    const ranged = await fetch(await run(store.urlFor(key)), { headers: { Range: "bytes=5242870-5242889" } });
    expect(ranged.status).toBe(206);
    expect(Buffer.from(await ranged.arrayBuffer()).equals(bytes.subarray(5242870, 5242890))).toBe(true);
  }, 60_000);

  it("stores an empty file", async () => {
    const key = mediaKeys.original("empty", "t1", "mp4");
    expect(await run(store.putFile(key, fileWith("empty.bin", "")))).toEqual({ key, sizeBytes: 0 });
    expect(await run(store.list(mediaKeys.session("empty")))).toEqual([{ key, sizeBytes: 0 }]);
  });

  it("fails for a local file that does not exist, and stores nothing", async () => {
    const key = mediaKeys.original("missing-file", "t1", "mp4");
    expect(await failure(store.putFile(key, join(scratch, "nope.bin")))).toContain("nope.bin");
    expect(await keysUnder(mediaKeys.session("missing-file"))).toEqual([]);
  });
});

describe("listing and deleting by prefix", () => {
  it("pages through more objects than one listing returns, for list and for deletePrefix", async () => {
    const paged = await storeWith({ listPageSize: 3 });
    const source = fileWith("tiny.bin", "x");
    const inside = Array.from({ length: 8 }, (_, i) => mediaKeys.original("paged", `t${i}`, "mp4"));
    const outside = mediaKeys.original("paged-other", "t0", "mp4");
    for (const key of [...inside, outside]) await run(paged.putFile(key, source));

    expect((await run(paged.list(mediaKeys.session("paged")))).map((object) => object.key)).toEqual(inside);

    await run(paged.deletePrefix(mediaKeys.session("paged")));
    expect(await keysUnder(mediaKeys.session("paged"))).toEqual([]);
    // "sessions/paged-other/" shares leading characters but is not under "sessions/paged/".
    expect(await keysUnder(mediaKeys.session("paged-other"))).toEqual([outside]);
  });

  it("deletes more objects than one delete request may name", async () => {
    // S3 takes at most 1000 keys per delete request.
    const source = fileWith("one.bin", "1");
    const keys = Array.from({ length: 1003 }, (_, i) => `bulk/${String(i).padStart(4, "0")}.bin`);
    await run(Effect.forEach(keys, (key) => store.putFile(key, source), { concurrency: 24, discard: true }));
    expect(await keysUnder("bulk/")).toEqual(keys);
    await run(store.deletePrefix("bulk/"));
    expect(await keysUnder("bulk/")).toEqual([]);
  }, 120_000);

  it("refuses an empty prefix and deletes nothing", async () => {
    const key = mediaKeys.original("keep", "t1", "mp4");
    await run(store.putFile(key, fileWith("keep.bin", "keep")));
    expect(await failure(store.deletePrefix(""))).toContain("refusing");
    expect(await keysUnder(mediaKeys.session("keep"))).toEqual([key]);
  });

  it("succeeds when nothing is under the prefix", async () => {
    await run(store.deletePrefix("sessions/never-existed/"));
    expect(await keysUnder("sessions/never-existed/")).toEqual([]);
  });
});

describe("plain helpers", () => {
  it("writes a Content-Disposition a browser reads as a download with that name", () => {
    expect(contentDispositionFor("game 1.mp4")).toBe(`attachment; filename="game 1.mp4"; filename*=UTF-8''game%201.mp4`);
    // Nothing in the name can end the quoted string or start another header.
    const hostile = contentDispositionFor('a"; x=1\r\nSet-Cookie: b\\(1)\'.mp4');
    expect(hostile).toBe(
      `attachment; filename="a_; x=1__Set-Cookie: b_(1)'.mp4"; filename*=UTF-8''a%22%3B%20x%3D1%0D%0ASet-Cookie%3A%20b%5C%281%29%27.mp4`,
    );
  });

  it("splits lists into runs no longer than the limit, keeping order", () => {
    expect(chunksOf([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunksOf([1, 2], 2)).toEqual([[1, 2]]);
    expect(chunksOf([], 2)).toEqual([]);
  });
});
