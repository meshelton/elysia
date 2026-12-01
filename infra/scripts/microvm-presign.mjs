#!/usr/bin/env node
// Prints a presigned Spaces (S3) link, for the MicroVM renderer proof.
//
//   SPACES_KEY=... SPACES_SECRET=... node infra/scripts/microvm-presign.mjs <GET|PUT> <region> <bucket> <key> [seconds]
//
// Signature Version 4 in the query string, with only the host header signed,
// so the holder of the link needs nothing else.
import { createHash, createHmac } from "node:crypto";

export const presign = ({ method, region, bucket, key, expires = 3600, accessKey, secretKey, now = new Date() }) => {
  const host = `${bucket}.${region}.digitaloceanspaces.com`;
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const date = stamp.slice(0, 8);
  // Spaces accepts any region in the signature; the host picks the region.
  const scope = `${date}/us-east-1/s3/aws4_request`;
  const path = "/" + key.split("/").map(encodeURIComponent).join("/");
  const query = new URLSearchParams({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${accessKey}/${scope}`,
    "X-Amz-Date": stamp,
    "X-Amz-Expires": String(expires),
    "X-Amz-SignedHeaders": "host",
  });
  query.sort();
  const canonical = [method, path, query.toString().replace(/\+/g, "%20"), `host:${host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
  const hmac = (k, data) => createHmac("sha256", k).update(data).digest();
  const signingKey = ["us-east-1", "s3", "aws4_request"].reduce(hmac, hmac(`AWS4${secretKey}`, date));
  const signature = hmac(signingKey, toSign).toString("hex");
  return `https://${host}${path}?${query.toString().replace(/\+/g, "%20")}&X-Amz-Signature=${signature}`;
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const [method, region, bucket, key, expires] = process.argv.slice(2);
  const { SPACES_KEY: accessKey, SPACES_SECRET: secretKey } = process.env;
  if (!method || !region || !bucket || !key || !accessKey || !secretKey) {
    console.error("usage: SPACES_KEY=... SPACES_SECRET=... microvm-presign.mjs <GET|PUT> <region> <bucket> <key> [seconds]");
    process.exit(2);
  }
  console.log(presign({ method, region, bucket, key, expires: Number(expires ?? 3600), accessKey, secretKey }));
}
