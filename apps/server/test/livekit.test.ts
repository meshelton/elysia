import { createHash } from "node:crypto";
import { AccessToken, TokenVerifier, WebhookEvent } from "livekit-server-sdk";
import { describe, expect, it } from "vitest";
import { autoEgress, RAW_FILEPATH } from "../src/livekit/recording.ts";
import { invalidTokenRequest, roomToken } from "../src/livekit/token.ts";
import { makeWebhookLog, summarize, verifyWebhook, WebhookRejected } from "../src/livekit/webhooks.ts";

const keys = { apiKey: "APItest", apiSecret: "a-test-secret-that-is-long-enough-123456" };

/** Sign a body the way LiveKit does: a JWT carrying the body's SHA-256. */
const sign = async (body: string, signer = keys): Promise<string> => {
  const token = new AccessToken(signer.apiKey, signer.apiSecret);
  token.sha256 = createHash("sha256").update(body).digest("base64");
  return token.toJwt();
};

const egressEnded = JSON.stringify({
  event: "egress_ended",
  id: "EV_abc123",
  createdAt: 1796100000,
  egressInfo: {
    egressId: "EG_1",
    roomName: "night",
    status: "EGRESS_COMPLETE",
    startedAt: "1796099990000000000",
    endedAt: "1796100000000000000",
    track: { roomName: "night", trackId: "TR_cam" },
    fileResults: [
      {
        filename: "raw/night/sam/camera-TR_cam-2026-11-30T220000.mp4",
        location: "https://nyc3.digitaloceanspaces.com/bucket/raw/night/sam/camera-TR_cam-2026-11-30T220000.mp4",
        startedAt: "1796099990500000000",
        endedAt: "1796100000000000000",
        size: "1048576",
      },
    ],
  },
});

describe("room tokens", () => {
  it("lets one person join and publish in one room", async () => {
    const jwt = await roomToken(keys, { identity: "sam", name: "Sam", room: "night" });
    const claims = await new TokenVerifier(keys.apiKey, keys.apiSecret).verify(jwt);
    expect(claims.sub).toBe("sam");
    expect(claims.name).toBe("Sam");
    expect(claims.video).toMatchObject({ room: "night", roomJoin: true, canPublish: true, canSubscribe: true });
    expect(claims.video?.roomAdmin).toBeFalsy();
    expect(claims.video?.roomCreate).toBeFalsy();
  });

  it("is rejected by a server with a different secret", async () => {
    const jwt = await roomToken(keys, { identity: "sam", room: "night" });
    await expect(new TokenVerifier(keys.apiKey, "another-secret-another-secret-123456").verify(jwt)).rejects.toThrow();
  });

  it("refuses identities and rooms that would not be safe in a file path", () => {
    expect(invalidTokenRequest({ identity: "sam", room: "night-1" })).toBeUndefined();
    expect(invalidTokenRequest({ identity: "../etc", room: "night" })).toMatch(/identity/);
    expect(invalidTokenRequest({ identity: "sam", room: "a/b" })).toMatch(/room/);
    expect(invalidTokenRequest({ identity: "", room: "night" })).toMatch(/identity/);
    expect(invalidTokenRequest({ room: "night" })).toMatch(/identity/);
    expect(invalidTokenRequest({ identity: "sam", room: "night", name: "x".repeat(65) })).toMatch(/name/);
  });
});

describe("auto egress", () => {
  const store = {
    bucket: "recordings",
    endpoint: "https://nyc3.digitaloceanspaces.com",
    region: "nyc3",
    accessKey: "AK",
    secret: "SK",
  };

  it("records every track to raw/<room>/<participant>/ in the bucket", () => {
    const tracks = autoEgress(store).tracks!;
    expect(tracks.filepath).toBe(RAW_FILEPATH);
    expect(RAW_FILEPATH).toBe("raw/{room_name}/{publisher_identity}/{track_source}-{track_id}-{time}");
    expect(tracks.output.case).toBe("s3");
    expect(tracks.output.value).toMatchObject({
      bucket: "recordings",
      endpoint: "https://nyc3.digitaloceanspaces.com",
      region: "nyc3",
      accessKey: "AK",
      secret: "SK",
      forcePathStyle: true,
    });
  });

  it("records tracks only, not a composite of the room", () => {
    const egress = autoEgress(store);
    expect(egress.room).toBeUndefined();
    expect(egress.participant).toBeUndefined();
  });
});

describe("webhook verification", () => {
  it("accepts a body signed with our key", async () => {
    const event = await verifyWebhook(keys, egressEnded, await sign(egressEnded));
    expect(event.event).toBe("egress_ended");
    expect(event.id).toBe("EV_abc123");
  });

  it("rejects a body changed after signing", async () => {
    const authorization = await sign(egressEnded);
    const tampered = egressEnded.replace("EGRESS_COMPLETE", "EGRESS_FAILED");
    await expect(verifyWebhook(keys, tampered, authorization)).rejects.toBeInstanceOf(WebhookRejected);
  });

  it("rejects a signature made with another secret", async () => {
    const forged = await sign(egressEnded, { apiKey: keys.apiKey, apiSecret: "attacker-secret-attacker-secret-1234" });
    await expect(verifyWebhook(keys, egressEnded, forged)).rejects.toBeInstanceOf(WebhookRejected);
  });

  it("rejects a missing or garbage Authorization header", async () => {
    await expect(verifyWebhook(keys, egressEnded, undefined)).rejects.toBeInstanceOf(WebhookRejected);
    await expect(verifyWebhook(keys, egressEnded, "not-a-jwt")).rejects.toBeInstanceOf(WebhookRejected);
  });
});

describe("webhook summaries and idempotency", () => {
  const summary = summarize(WebhookEvent.fromJsonString(egressEnded, { ignoreUnknownFields: true }));

  it("keeps who, which track, the file and the server-clock times", () => {
    expect(summary).toMatchObject({
      id: "EV_abc123",
      event: "egress_ended",
      createdAt: 1796100000,
      room: "night",
      egress: {
        egressId: "EG_1",
        status: "EGRESS_COMPLETE",
        trackId: "TR_cam",
        startedAt: "1796099990000000000",
        endedAt: "1796100000000000000",
      },
    });
    expect(summary.egress?.files).toEqual([
      {
        filename: "raw/night/sam/camera-TR_cam-2026-11-30T220000.mp4",
        location: "https://nyc3.digitaloceanspaces.com/bucket/raw/night/sam/camera-TR_cam-2026-11-30T220000.mp4",
        startedAt: "1796099990500000000",
        endedAt: "1796100000000000000",
        size: "1048576",
      },
    ]);
  });

  it("records an event once, however often it is delivered", () => {
    const log = makeWebhookLog();
    expect(log.record(summary)).toBe("recorded");
    expect(log.record(summary)).toBe("duplicate");
    expect(log.record({ ...summary })).toBe("duplicate");
    expect(log.list()).toHaveLength(1);
    expect(log.record({ ...summary, id: "EV_other" })).toBe("recorded");
    expect(log.list().map((e) => e.id)).toEqual(["EV_abc123", "EV_other"]);
  });
});
