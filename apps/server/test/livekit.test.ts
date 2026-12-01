/**
 * The `LiveKit` service on the real SDK, without a LiveKit server: tokens and
 * webhooks are only signatures, and the room calls are checked against a
 * small local HTTP server that speaks LiveKit's API (Twirp: JSON over POST)
 * well enough to show what the SDK sends and how its answers are read.
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as Effect from "effect/Effect";
import { AccessToken, TokenVerifier } from "livekit-server-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEPARTURE_TIMEOUT_SECONDS, LiveKitLive, makeLiveKit } from "../src/livekit/LiveKitLive.ts";
import { autoEgress, RAW_FILEPATH } from "../src/livekit/recording.ts";
import { invalidTokenRequest, roomToken } from "../src/livekit/token.ts";
import { LiveKit, LiveKitUnavailable, WebhookRejected } from "../src/services/LiveKit.ts";

const keys = { apiKey: "APItest", apiSecret: "a-test-secret-that-is-long-enough-123456" };

/** Sign a body the way LiveKit does: a JWT carrying the body's SHA-256. */
const sign = async (body: string, signer = keys): Promise<string> => {
  const token = new AccessToken(signer.apiKey, signer.apiSecret);
  token.sha256 = createHash("sha256").update(body).digest("base64");
  return token.toJwt();
};

const room = "0c5a7c0e-7c1f-4a57-9d0b-3c1f1f6d2a10";

const egressEnded = JSON.stringify({
  event: "egress_ended",
  id: "EV_abc123",
  createdAt: 1796100000,
  egressInfo: {
    egressId: "EG_1",
    roomName: room,
    status: "EGRESS_COMPLETE",
    startedAt: "1796099990000000000",
    endedAt: "1796100000000000000",
    track: { roomName: room, trackId: "TR_cam" },
    fileResults: [
      {
        filename: `raw/${room}/sam/camera-TR_cam-2026-11-30T220000.mp4`,
        location: `https://nyc3.digitaloceanspaces.com/bucket/raw/${room}/sam/camera-TR_cam-2026-11-30T220000.mp4`,
        startedAt: "1796099990500000000",
        endedAt: "1796100000250000000",
        size: "1048576",
      },
    ],
  },
});

const egressAborted = JSON.stringify({
  event: "egress_ended",
  id: "EV_aborted",
  createdAt: 1796100000,
  egressInfo: {
    egressId: "EG_2",
    roomName: room,
    status: "EGRESS_ABORTED",
    startedAt: "0",
    endedAt: "1796100000000000000",
    track: { roomName: room, trackId: "TR_silent" },
    error: "Stop called before pipeline could start",
  },
});

const trackPublished = JSON.stringify({
  event: "track_published",
  id: "EV_pub1",
  createdAt: 1796099985,
  room: { sid: "RM_1", name: room },
  participant: { sid: "PA_1", identity: "u-sam", name: "Sam" },
  track: { sid: "TR_screen", type: "VIDEO", source: "SCREEN_SHARE", name: "", mimeType: "video/VP8" },
});

const roomFinished = JSON.stringify({
  event: "room_finished",
  id: "EV_fin1",
  createdAt: 1796100100,
  room: { sid: "RM_1", name: room },
});

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
const failureOf = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));

/** The service with the media server off: no `host`. */
const off = makeLiveKit({ ...keys, publicUrl: "wss://live.example.test" });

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

describe("LiveKit.tokenFor", () => {
  it("makes a token the SDK verifies, for that user in that one room", async () => {
    const jwt = await run(off.tokenFor({ identity: "u-sam", name: "Sam", room }));
    const claims = await new TokenVerifier(keys.apiKey, keys.apiSecret).verify(jwt);
    expect(claims.sub).toBe("u-sam");
    expect(claims.name).toBe("Sam");
    expect(claims.video?.room).toBe(room);
    expect(claims.video?.roomJoin).toBe(true);
    expect(claims.video?.canPublish).toBe(true);
    // Nothing that reaches beyond the one room.
    expect(claims.video?.roomAdmin).toBeFalsy();
    expect(claims.video?.roomCreate).toBeFalsy();
    expect(claims.video?.roomList).toBeFalsy();
    expect(claims.video?.roomRecord).toBeFalsy();
  });

  it("names a different room in a different token", async () => {
    const other = "5b0f3f86-5a3e-4d5c-8d5f-0e8f5f1f7c11";
    const claims = await new TokenVerifier(keys.apiKey, keys.apiSecret).verify(
      await run(off.tokenFor({ identity: "u-sam", name: "Sam", room: other })),
    );
    expect(claims.video?.room).toBe(other);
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

describe("LiveKit.readWebhook", () => {
  it("reads a finished recording: the track, the file and times in milliseconds", async () => {
    const event = await run(off.readWebhook(egressEnded, await sign(egressEnded)));
    expect(event).toEqual({
      id: "EV_abc123",
      kind: "egress_ended",
      room,
      // `createdAt` arrives in seconds.
      createdAtMs: 1796100000_000,
      recording: {
        trackSid: "TR_cam",
        complete: true,
        file: `raw/${room}/sam/camera-TR_cam-2026-11-30T220000.mp4`,
        // The file's own times, which arrive in nanoseconds.
        startedAtMs: 1796099990_500,
        endedAtMs: 1796100000_250,
      },
    });
  });

  it("reads an aborted recording as incomplete, with no file", async () => {
    const event = await run(off.readWebhook(egressAborted, await sign(egressAborted)));
    expect(event.kind).toBe("egress_ended");
    expect(event.recording).toEqual({
      trackSid: "TR_silent",
      complete: false,
      endedAtMs: 1796100000_000,
      error: "Stop called before pipeline could start",
    });
  });

  it("does not call a failed recording complete even though it left a file", async () => {
    const failed = egressEnded.replace("EGRESS_COMPLETE", "EGRESS_FAILED");
    const event = await run(off.readWebhook(failed, await sign(failed)));
    expect(event.recording?.complete).toBe(false);
  });

  it("reads a published track: who, which track and its source", async () => {
    const event = await run(off.readWebhook(trackPublished, await sign(trackPublished)));
    expect(event).toEqual({
      id: "EV_pub1",
      kind: "track_published",
      room,
      createdAtMs: 1796099985_000,
      participant: { identity: "u-sam", name: "Sam" },
      track: { sid: "TR_screen", source: "screen_share", name: "", mimeType: "video/VP8" },
    });
  });

  it("reads a finished room", async () => {
    const event = await run(off.readWebhook(roomFinished, await sign(roomFinished)));
    expect(event).toEqual({ id: "EV_fin1", kind: "room_finished", room, createdAtMs: 1796100100_000 });
  });

  it("reads an event it has no use for as `other`", async () => {
    const updated = JSON.stringify({ event: "egress_updated", id: "EV_u", createdAt: 1, egressInfo: { roomName: room } });
    const event = await run(off.readWebhook(updated, await sign(updated)));
    expect(event.kind).toBe("other");
    expect(event.recording).toBeUndefined();
  });

  it("rejects a body changed after signing", async () => {
    const authorization = await sign(egressEnded);
    const tampered = egressEnded.replace("TR_cam", "TR_mic");
    expect(await failureOf(off.readWebhook(tampered, authorization))).toBeInstanceOf(WebhookRejected);
  });

  it("rejects a signature made with another secret", async () => {
    const forged = await sign(egressEnded, { apiKey: keys.apiKey, apiSecret: "attacker-secret-attacker-secret-1234" });
    expect(await failureOf(off.readWebhook(egressEnded, forged))).toBeInstanceOf(WebhookRejected);
  });

  it("rejects a missing or garbage Authorization header", async () => {
    expect(await failureOf(off.readWebhook(egressEnded, undefined))).toBeInstanceOf(WebhookRejected);
    expect(await failureOf(off.readWebhook(egressEnded, "not-a-jwt"))).toBeInstanceOf(WebhookRejected);
  });

  it("rejects a token of ours that does not sign a body at all", async () => {
    // A room token is signed with the same key. It must not pass as a webhook signature.
    const roomJwt = await run(off.tokenFor({ identity: "u-sam", name: "Sam", room }));
    expect(await failureOf(off.readWebhook(egressEnded, roomJwt))).toBeInstanceOf(WebhookRejected);
  });
});

describe("LiveKit with the media server off", () => {
  it("is not available, has no address, and fails every room call", async () => {
    expect(off.publicUrl).toBeUndefined();
    expect(await run(off.available)).toBe(false);
    expect(await failureOf(off.listRooms)).toBeInstanceOf(LiveKitUnavailable);
    expect(await failureOf(off.createRoom(room))).toBeInstanceOf(LiveKitUnavailable);
    expect(await failureOf(off.deleteRoom(room))).toBeInstanceOf(LiveKitUnavailable);
    expect(await failureOf(off.activeRecordings(room))).toBeInstanceOf(LiveKitUnavailable);
    const feed = { room, identity: "feed:u-sam:k", name: "Sam", label: "Factorio" };
    expect(await failureOf(off.createFeedIngress(feed))).toBeInstanceOf(LiveKitUnavailable);
    expect(await failureOf(off.deleteIngress("IN_x"))).toBeInstanceOf(LiveKitUnavailable);
    expect(await failureOf(off.deleteIngresses(room))).toBeInstanceOf(LiveKitUnavailable);
  });

  it("is provided as a Layer", async () => {
    const available = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* LiveKit).available;
      }).pipe(Effect.provide(LiveKitLive(keys))),
    );
    expect(available).toBe(false);
  });
});

describe("LiveKit against a server", () => {
  /** What the stand-in server was asked, and how it should answer. */
  let requests: Array<{ path: string; body: any; authorization: string | undefined }> = [];
  let rooms: string[] = [];
  let ingresses: Array<{ ingressId: string; roomName: string }> = [];
  /** What LiveKit's `ingress.whip_base_url` is set to; empty when it is not set. */
  let whipBaseUrl = "";
  let hang = false;
  let broken = false;
  let server: Server;
  let host = "";

  beforeAll(async () => {
    server = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk) => (text += chunk));
      request.on("end", () => {
        const path = request.url ?? "";
        const body = JSON.parse(text || "{}");
        requests.push({ path, body, authorization: request.headers.authorization });
        if (hang) return; // Never answer: a server that accepts the connection and goes quiet.
        const answer = (status: number, value: unknown) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(value));
        };
        if (broken) return answer(500, { code: "internal", msg: "redis is down" });
        if (path === "/twirp/livekit.RoomService/ListRooms") return answer(200, { rooms: rooms.map((name) => ({ name })) });
        if (path === "/twirp/livekit.RoomService/CreateRoom") return answer(200, { name: body.name });
        if (path === "/twirp/livekit.RoomService/DeleteRoom") {
          return rooms.includes(body.room)
            ? answer(200, {})
            : answer(404, { code: "not_found", msg: "requested room does not exist" });
        }
        if (path === "/twirp/livekit.Egress/ListEgress") {
          return answer(200, { items: [{ egressId: "EG_1", roomName: body.roomName }, { egressId: "EG_2", roomName: body.roomName }] });
        }
        if (path === "/twirp/livekit.Ingress/CreateIngress") {
          const made = { ingressId: `IN_${ingresses.length + 1}`, roomName: body.roomName };
          ingresses.push(made);
          return answer(200, { ...body, ...made, url: whipBaseUrl, streamKey: "stream-key-1" });
        }
        if (path === "/twirp/livekit.Ingress/ListIngress") {
          return answer(200, { items: ingresses.filter((ingress) => ingress.roomName === body.roomName) });
        }
        if (path === "/twirp/livekit.Ingress/DeleteIngress") {
          const found = ingresses.find((ingress) => ingress.ingressId === body.ingressId);
          ingresses = ingresses.filter((ingress) => ingress !== found);
          return found ? answer(200, found) : answer(404, { code: "not_found", msg: "ingress does not exist" });
        }
        return answer(500, { code: "internal", msg: "unexpected call" });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  beforeEach(() => {
    requests = [];
    rooms = [room];
    ingresses = [];
    whipBaseUrl = "https://live.example.test/w";
    hang = false;
    broken = false;
  });

  const recordings = {
    bucket: "recordings",
    endpoint: "https://nyc3.digitaloceanspaces.com",
    region: "nyc3",
    accessKey: "AK",
    secretKey: "SK",
  };
  const on = () => makeLiveKit({ ...keys, host, publicUrl: "wss://live.example.test", recordings });

  it("is available, with the public address, and lists the rooms by name", async () => {
    const livekit = on();
    expect(livekit.publicUrl).toBe("wss://live.example.test");
    expect(await run(livekit.available)).toBe(true);
    expect(await run(livekit.listRooms)).toEqual([room]);
    // Every call carries a token signed with our key.
    const bearer = requests[0]!.authorization!.replace(/^Bearer /, "");
    await expect(new TokenVerifier(keys.apiKey, keys.apiSecret).verify(bearer)).resolves.toBeDefined();
  });

  it("makes a room that records every track to the bucket, and outlives a short break", async () => {
    await run(on().createRoom(room));
    const created = requests.find((request) => request.path.endsWith("/CreateRoom"))!.body;
    expect(created.name).toBe(room);
    expect(created.departureTimeout).toBe(DEPARTURE_TIMEOUT_SECONDS);
    expect(created.egress.tracks.filepath).toBe(RAW_FILEPATH);
    expect(created.egress.tracks.s3).toMatchObject({
      bucket: "recordings",
      endpoint: "https://nyc3.digitaloceanspaces.com",
      region: "nyc3",
      accessKey: "AK",
      secret: "SK",
      forcePathStyle: true,
    });
  });

  it("refuses to make a room that would record nothing", async () => {
    const livekit = makeLiveKit({ ...keys, host, publicUrl: "wss://live.example.test" });
    expect(await failureOf(livekit.createRoom(room))).toBeInstanceOf(LiveKitUnavailable);
    expect(requests).toEqual([]);
  });

  it("deletes a room, and takes a room that is already gone as deleted", async () => {
    await run(on().deleteRoom(room));
    await run(on().deleteRoom("9d2b1a34-0000-4000-8000-000000000000"));
    expect(requests.map((request) => request.body.room)).toEqual([room, "9d2b1a34-0000-4000-8000-000000000000"]);
  });

  it("counts the room's recordings that have not finished", async () => {
    expect(await run(on().activeRecordings(room))).toBe(2);
    expect(requests[0]!.body).toMatchObject({ roomName: room, active: true });
  });

  it("makes a WHIP ingress that passes the stream on untouched, under the feed's identity and the owner's name", async () => {
    const feed = await run(
      on().createFeedIngress({ room, identity: "feed:u-sam:a1.RmFjdG9yaW8", name: "Sam", label: "Factorio" }),
    );
    expect(feed).toEqual({ ingressId: "IN_1", whipUrl: "https://live.example.test/w", streamKey: "stream-key-1" });
    expect(requests[0]!.body).toMatchObject({
      inputType: "WHIP_INPUT",
      name: "Factorio",
      roomName: room,
      participantIdentity: "feed:u-sam:a1.RmFjdG9yaW8",
      participantName: "Sam",
      enableTranscoding: false,
    });
  });

  it("fails rather than hand out a feed with nowhere to send it, when LiveKit has no WHIP address", async () => {
    whipBaseUrl = "";
    const made = on().createFeedIngress({ room, identity: "feed:u-sam:k", name: "Sam", label: "Factorio" });
    expect(await failureOf(made)).toBeInstanceOf(LiveKitUnavailable);
  });

  it("deletes an ingress, and takes one that is already gone as deleted", async () => {
    const livekit = on();
    const feed = await run(livekit.createFeedIngress({ room, identity: "feed:u-sam:k", name: "Sam", label: "Factorio" }));
    await run(livekit.deleteIngress(feed.ingressId));
    expect(ingresses).toEqual([]);
    await run(livekit.deleteIngress(feed.ingressId));
  });

  it("deletes every ingress of a room and leaves other rooms' alone", async () => {
    const livekit = on();
    const other = "9d2b1a34-0000-4000-8000-000000000000";
    const feed = { identity: "feed:u-sam:k", name: "Sam", label: "Factorio" };
    await run(livekit.createFeedIngress({ ...feed, room }));
    await run(livekit.createFeedIngress({ ...feed, room }));
    await run(livekit.createFeedIngress({ ...feed, room: other }));
    await run(livekit.deleteIngresses(room));
    expect(ingresses).toEqual([{ ingressId: "IN_3", roomName: other }]);
  });

  it("fails room calls with LiveKitUnavailable when the server answers with an error", async () => {
    broken = true;
    const livekit = on();
    expect(await failureOf(livekit.listRooms)).toBeInstanceOf(LiveKitUnavailable);
    expect(await run(livekit.available)).toBe(false);
  });

  it("answers `available` quickly when nothing listens at the address", async () => {
    const livekit = makeLiveKit({ ...keys, host: "http://127.0.0.1:1", recordings });
    const started = Date.now();
    expect(await run(livekit.available)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await failureOf(livekit.listRooms)).toBeInstanceOf(LiveKitUnavailable);
  });

  it("answers `available` after its short timeout when the server accepts and never answers", async () => {
    hang = true;
    const livekit = makeLiveKit({ ...keys, host, recordings, availableTimeoutSeconds: 0.3 });
    const started = Date.now();
    expect(await run(livekit.available)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(requests).toHaveLength(1);
  });
});
