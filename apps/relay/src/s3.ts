// The S3 calls the relay needs (put, get, head, list, and a multipart upload
// for files of any size), signed with AWS Signature Version 4 by hand.
// Path-style addresses, so it works against MinIO, DigitalOcean Spaces and R2
// as well as AWS. Every call has a time limit: storage that accepts a
// connection and never answers must not hold anything up for ever.
import { createHash, createHmac } from "node:crypto";

export type S3Config = { endpoint: string; region: string; bucket: string; accessKey: string; secretKey: string };

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
const encode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

const REQUEST_TIMEOUT_MS = 30_000;

const request = async (config: S3Config, method: string, key: string, query: Record<string, string>, body?: Uint8Array | string, unsigned: Record<string, string> = {}): Promise<Response> => {
  const url = new URL(config.endpoint);
  const path = `/${config.bucket}${key ? "/" + key.split("/").map(encode).join("/") : ""}`;
  const queryString = Object.keys(query).sort().map((k) => `${encode(k)}=${encode(query[k]!)}`).join("&");
  const now = new Date().toISOString().replace(/[-:]|\.\d{3}/g, ""); // 20261201T120000Z
  const day = now.slice(0, 8);
  const payloadHash = sha256(body ?? "");
  const headers: Record<string, string> = { host: url.host, "x-amz-content-sha256": payloadHash, "x-amz-date": now };
  const signedHeaders = Object.keys(headers).sort().join(";");
  const canonical = [method, path, queryString, ...Object.keys(headers).sort().map((h) => `${h}:${headers[h]}`), "", signedHeaders, payloadHash].join("\n");
  const scope = `${day}/${config.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", now, scope, sha256(canonical)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac("AWS4" + config.secretKey, day), config.region), "s3"), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(toSign).digest("hex");
  const { host: _host, ...sent } = headers;
  const init: RequestInit = {
    method,
    headers: { ...unsigned, ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
  if (body !== undefined) init.body = body as unknown as BodyInit;
  return fetch(`${url.origin}${path}${queryString ? "?" + queryString : ""}`, init);
};

const ok = async (response: Response, what: string): Promise<Response> => {
  if (!response.ok) throw new Error(`${what}: ${response.status} ${(await response.text()).slice(0, 300)}`);
  return response;
};

/** Makes the bucket if it is not there. For local runs; a real bucket is made by the stack. */
export const createBucket = async (config: S3Config): Promise<void> => {
  const response = await request(config, "PUT", "", {});
  if (!response.ok && response.status !== 409) throw new Error(`create bucket: ${response.status} ${await response.text()}`);
  await response.arrayBuffer().catch(() => {});
};

export const putObject = async (config: S3Config, key: string, body: Uint8Array | string): Promise<void> => {
  await (await ok(await request(config, "PUT", key, {}, body), `put ${key}`)).arrayBuffer();
};

export const getObject = async (config: S3Config, key: string): Promise<Buffer> =>
  Buffer.from(await (await ok(await request(config, "GET", key, {}), `get ${key}`)).arrayBuffer());

/** A GET as storage answers it, with a byte range when given: for readers that seek (the tests' proxy). */
export const getObjectResponse = (config: S3Config, key: string, range?: string): Promise<Response> => request(config, "GET", key, {}, undefined, range ? { range } : {});

/** The object, or undefined when there is none. Any other failure throws. */
export const getObjectIfThere = async (config: S3Config, key: string): Promise<Buffer | undefined> => {
  const response = await request(config, "GET", key, {});
  if (response.status === 404) {
    await response.arrayBuffer().catch(() => {});
    return undefined;
  }
  return Buffer.from(await (await ok(response, `get ${key}`)).arrayBuffer());
};

const unescapeXml = (text: string) => text.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Every key under a prefix with its size, in key order. */
export const listObjects = async (config: S3Config, prefix: string): Promise<{ key: string; size: number }[]> => {
  const found: { key: string; size: number }[] = [];
  let token: string | undefined;
  do {
    const query: Record<string, string> = { "list-type": "2", prefix };
    if (token) query["continuation-token"] = token;
    const xml = await (await ok(await request(config, "GET", "", query), `list ${prefix}`)).text();
    for (const m of xml.matchAll(/<Contents>.*?<Key>(.*?)<\/Key>.*?<Size>(\d+)<\/Size>.*?<\/Contents>/gs)) {
      found.push({ key: unescapeXml(m[1]!), size: Number(m[2]) });
    }
    const next = xml.match(/<NextContinuationToken>(.*?)<\/NextContinuationToken>/)?.[1];
    token = next === undefined ? undefined : unescapeXml(next);
  } while (token);
  return found.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
};

/**
 * An upload in parts, for a file that is produced as a stream and may be
 * gigabytes. Nothing appears at the key until `complete`; an upload that is
 * abandoned leaves no object behind (its parts linger until `abort`, the
 * next close of the room (`abortMultipartUploads`) or the bucket's lifecycle
 * rule removes them).
 */
export type MultipartUpload = {
  /** Uploads part `number` (from 1). Parts may be sent in any order; the file is their bodies in number order. */
  part: (number: number, body: Uint8Array) => Promise<void>;
  complete: () => Promise<void>;
  abort: () => Promise<void>;
};

export const startMultipartUpload = async (config: S3Config, key: string): Promise<MultipartUpload> => {
  const created = await (await ok(await request(config, "POST", key, { uploads: "" }, ""), `start upload ${key}`)).text();
  const uploadId = created.match(/<UploadId>(.*?)<\/UploadId>/)?.[1];
  if (!uploadId) throw new Error(`start upload ${key}: no upload id in the answer`);
  const id = unescapeXml(uploadId);
  const etags: string[] = [];
  return {
    part: async (number, body) => {
      const response = await ok(await request(config, "PUT", key, { partNumber: String(number), uploadId: id }, body), `upload part ${number} of ${key}`);
      await response.arrayBuffer();
      const etag = response.headers.get("etag");
      if (!etag) throw new Error(`upload part ${number} of ${key}: no ETag in the answer`);
      etags[number - 1] = etag;
    },
    complete: async () => {
      for (let i = 0; i < etags.length; i++) if (!etags[i]) throw new Error(`complete upload ${key}: part ${i + 1} was never uploaded`);
      const xml = `<CompleteMultipartUpload>${etags.map((etag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${etag}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
      const answer = await (await ok(await request(config, "POST", key, { uploadId: id }, xml), `complete upload ${key}`)).text();
      // S3 can answer 200 with an error inside.
      if (/<Error>/.test(answer)) throw new Error(`complete upload ${key}: ${answer.slice(0, 300)}`);
    },
    abort: async () => {
      await (await request(config, "DELETE", key, { uploadId: id })).arrayBuffer().catch(() => {});
    },
  };
};

/**
 * Ends every unfinished upload in parts of one key, and says how many there
 * were. A conversion that was cut off (the relay died while a room was being
 * closed) leaves its parts in the bucket, where they are stored and paid for
 * but belong to no object; the next close of that room clears them (D45).
 * The listing is asked for by the exact key: MinIO answers `prefix` only for
 * a whole object name, and that is all this needs.
 */
export const abortMultipartUploads = async (config: S3Config, key: string): Promise<number> => {
  let aborted = 0;
  for (let rounds = 0; rounds < 20; rounds++) {
    const xml = await (await ok(await request(config, "GET", "", { uploads: "", prefix: key }), `list uploads of ${key}`)).text();
    const uploads = [...xml.matchAll(/<Upload>.*?<Key>(.*?)<\/Key>.*?<UploadId>(.*?)<\/UploadId>.*?<\/Upload>/gs)]
      .map((m) => ({ key: unescapeXml(m[1]!), uploadId: unescapeXml(m[2]!) }))
      .filter((upload) => upload.key === key);
    if (uploads.length === 0) break;
    for (const upload of uploads) {
      await (await ok(await request(config, "DELETE", key, { uploadId: upload.uploadId }), `abort upload of ${key}`)).arrayBuffer().catch(() => {});
      aborted++;
    }
  }
  return aborted;
};

/** What the relay does with storage, so that tests can stand in for it. */
export type Storage = {
  put: (key: string, body: Uint8Array | string) => Promise<void>;
  get: (key: string) => Promise<Buffer>;
  getIfThere: (key: string) => Promise<Buffer | undefined>;
  list: (prefix: string) => Promise<{ key: string; size: number }[]>;
  multipart: (key: string) => Promise<MultipartUpload>;
  /** Ends every unfinished upload in parts of this key; how many there were. */
  abortUploads: (key: string) => Promise<number>;
};

export const s3Storage = (config: S3Config): Storage => ({
  put: (key, body) => putObject(config, key, body),
  get: (key) => getObject(config, key),
  getIfThere: (key) => getObjectIfThere(config, key),
  list: (prefix) => listObjects(config, prefix),
  multipart: (key) => startMultipartUpload(config, key),
  abortUploads: (key) => abortMultipartUploads(config, key),
});
