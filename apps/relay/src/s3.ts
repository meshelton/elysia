// The four S3 calls the relay and its converter need (put, get, list, delete),
// signed with AWS Signature Version 4 by hand so the spike has no SDK. The real
// site already has an S3 layer (@distilled.cloud/s3); a production relay would
// use whichever the rest of the server uses.
import { createHash, createHmac } from "node:crypto";

export type S3Config = { endpoint: string; region: string; bucket: string; accessKey: string; secretKey: string };

export const s3ConfigFromEnv = (): S3Config => ({
  endpoint: process.env["RELAY_S3_ENDPOINT"] ?? "http://127.0.0.1:9100",
  region: process.env["RELAY_S3_REGION"] ?? "us-east-1",
  bucket: process.env["RELAY_S3_BUCKET"] ?? "relay",
  accessKey: process.env["RELAY_S3_ACCESS_KEY"] ?? "relaydev",
  secretKey: process.env["RELAY_S3_SECRET_KEY"] ?? "relaydev-secret",
});

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
const encode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

const request = async (config: S3Config, method: string, key: string, query: Record<string, string>, body?: Uint8Array): Promise<Response> => {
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
    headers: { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` },
  };
  if (body) init.body = body as unknown as BodyInit;
  return fetch(`${url.origin}${path}${queryString ? "?" + queryString : ""}`, init);
};

const ok = async (response: Response, what: string): Promise<Response> => {
  if (!response.ok) throw new Error(`${what}: ${response.status} ${(await response.text()).slice(0, 300)}`);
  return response;
};

export const createBucket = async (config: S3Config): Promise<void> => {
  const response = await request(config, "PUT", "", {});
  if (!response.ok && response.status !== 409) throw new Error(`create bucket: ${response.status} ${await response.text()}`);
};

export const putObject = async (config: S3Config, key: string, body: Uint8Array): Promise<void> => {
  await ok(await request(config, "PUT", key, {}, body), `put ${key}`);
};

export const getObject = async (config: S3Config, key: string): Promise<Buffer> =>
  Buffer.from(await (await ok(await request(config, "GET", key, {}), `get ${key}`)).arrayBuffer());

/** Every key under a prefix with its size, in key order. */
export const listObjects = async (config: S3Config, prefix: string): Promise<{ key: string; size: number }[]> => {
  const found: { key: string; size: number }[] = [];
  let token: string | undefined;
  do {
    const query: Record<string, string> = { "list-type": "2", prefix };
    if (token) query["continuation-token"] = token;
    const xml = await (await ok(await request(config, "GET", "", query), `list ${prefix}`)).text();
    for (const m of xml.matchAll(/<Contents>.*?<Key>(.*?)<\/Key>.*?<Size>(\d+)<\/Size>.*?<\/Contents>/gs)) {
      found.push({ key: m[1]!.replace(/&amp;/g, "&"), size: Number(m[2]) });
    }
    token = xml.match(/<NextContinuationToken>(.*?)<\/NextContinuationToken>/)?.[1];
  } while (token);
  return found.sort((a, b) => (a.key < b.key ? -1 : 1));
};
