/**
 * The relay: what the site's API, the media relay and the room page agree on.
 *
 * This file is the whole contract (docs/DECISIONS.md, D41). Three programs
 * are written against it and none of them may assume anything about the
 * others that is not written here.
 *
 * WHO IS WHO
 *
 * - The **API** (`apps/server`) owns rooms, people, permissions and
 *   sessions. It decides that a room exists, who may enter and what they
 *   may send, and it turns what the relay reports into the session's events.
 * - The **relay** (`apps/relay`) owns media: transports, producers,
 *   consumers, the WHIP bridge for OBS and both recorders. It knows no
 *   users. It lets in only what carries a token the API signed, and it
 *   opens only the rooms the API told it to open.
 * - The **room page** (`apps/web`) talks to the API for a token and to the
 *   relay for everything else.
 *
 * The API and the relay share one secret (`RELAY_SECRET`). The API signs
 * tokens and commands with it; the relay signs callbacks with it. Neither
 * believes anything that is not signed.
 *
 * THE FIVE CONVERSATIONS (each has a section below)
 *
 * 1. Page -> API: `POST /api/live/join` answers a `RelayJoin` (`live.ts`):
 *    the relay's signalling address and a page token.
 * 2. Page <-> relay: one WebSocket at `RELAY_SIGNAL_PATH`, JSON messages.
 *    Requests and answers for media, and notifications for who is in the
 *    room and what they publish. Presence comes from here and nowhere else.
 * 3. OBS -> relay: WHIP at `RELAY_WHIP_PATH`, with a WHIP token as the
 *    bearer (the companion's `streamKey`).
 * 4. Relay -> API: signed callbacks to `RELAY_CALLBACK_PATH`.
 * 5. API -> relay: signed commands under `RELAY_COMMAND_PATHS`.
 *
 * TIME
 *
 * Every time in a message is Unix time on the **relay's** clock, in
 * milliseconds, in a field whose name ends in `AtMs`. Files in storage keep
 * the finer units the recorders write (`...Micros`, and nanoseconds in the
 * live index), also Unix time on the relay's clock. The API never mixes its
 * own clock into a night's media times: a session's time zero is the
 * `startedAtMs` of the first track the relay reported, and a track's offset
 * is `relayTrackOffsetSeconds`.
 *
 * DIFFERENCES FROM THE SPIKE (D38)
 *
 * - One WebSocket instead of eight HTTP calls, because the page must be
 *   told things (presence, speaking, "the night was ended") and a socket's
 *   life is a good measure of a person's presence.
 * - Tokens signed by the API instead of one shared `RELAY_TOKEN`, checked
 *   on the socket's first message and on WHIP.
 * - Rooms are opened by the API (`PUT`), not by whoever names one. A room
 *   that was closed can therefore not be re-opened by an old token.
 * - A track's source is one of four names plus an origin, not a free
 *   string, and its label is worked out by `describeRelayTrack`.
 * - WHIP takes the room, owner and label from the token, not from the path
 *   and query (`/whip/<room>?peer=&label=`).
 * - Packet-log pieces are filed under the relay's run id
 *   (`raw/<room>/pcap/<run>/000001.pcap`), so a relay that restarts
 *   mid-night does not overwrite the pieces it wrote before.
 * - The relay makes the per-track files at the night's end itself and
 *   reports them in one `room-closed` callback; the spike's `convert.ts`
 *   was a tool run by hand.
 * - The spike's `/stats`, `/taps` and `/stand-in-viewers` are test tools
 *   and not part of the contract.
 */
import * as Schema from "effect/Schema";
import { feedIdentity } from "./companion.ts";
import type { TrackKind } from "./events/common.ts";
import { Id } from "./ids.ts";
import { DEFAULT_FEED_LABEL, gameTrackName } from "./live.ts";

// ---- Versioning ---------------------------------------------------------------

/**
 * The version of everything in this file. It travels in the join answer, in
 * the socket's `join` request, in tokens, in callbacks and in the relay's
 * health answer.
 *
 * The rule, from the first time a relay runs anywhere but on a developer's
 * machine (none has yet):
 *
 * - The version stays the same for what an older reader can safely ignore
 *   or will never be sent: an optional field, a notification, a callback
 *   event, or a command that only a newer API sends (an older relay answers
 *   it 405). Every reader ignores fields and events it does not know (a
 *   notification or callback that does not decode is dropped, not an error).
 * - Anything else adds one: a field removed or given a new meaning, a new
 *   required field, and any change to a key or the layout of what is in
 *   storage, since files outlive the programs that wrote them.
 *
 * The API, the relay and the page are released together; a side that is
 * asked for a version it does not speak refuses (`version` on the socket,
 * 400 on HTTP) and says so loudly.
 *
 * Version 1 is the protocol as it stands at that first deploy. Before it,
 * while nothing but tests had run, it was changed without a new version,
 * against the rule above: the live index went from one `index.json` per
 * track to files of at most 150 pieces under `index/<ms>.json` (D45), and
 * `POST /v1/rooms/<room>/files` was added (D46). No bucket anywhere holds
 * the old layout.
 */
export const RELAY_PROTOCOL_VERSION = 1;

// ---- Settings -----------------------------------------------------------------

/**
 * The environment variables, by name, so that all three programs and the
 * stack use the same ones.
 *
 * On the API:
 * - `LIVE_BACKEND`: `livekit` (the default when unset) or `relay`.
 * - `RELAY_PUBLIC_URL`: the relay as browsers and OBS reach it, an origin
 *   such as `https://relay.example.com`. See `relaySignalUrl`, `relayWhipUrl`.
 * - `RELAY_INTERNAL_URL`: the relay as the API reaches it for commands,
 *   e.g. `http://relay:8787`. Unset: the public address.
 * - `RELAY_SECRET`: the shared secret, at least 32 characters.
 *
 * On the relay:
 * - `RELAY_SECRET`: the same.
 * - `RELAY_API_URL`: the API's origin as the relay reaches it; callbacks go
 *   to `<RELAY_API_URL><RELAY_CALLBACK_PATH>`.
 * - `RELAY_HTTP_PORT` (8787): signalling, WHIP and commands.
 * - `RELAY_MEDIA_PORT` (44444): the one UDP and TCP port for media.
 * - `RELAY_LISTEN_IPS`: addresses to listen on, comma separated.
 * - `RELAY_ANNOUNCED_ADDRESS`: the public address offered to clients for
 *   media, when it differs from what is listened on.
 * - `RELAY_S3_ENDPOINT`, `RELAY_S3_REGION`, `RELAY_S3_BUCKET`,
 *   `RELAY_S3_ACCESS_KEY`, `RELAY_S3_SECRET_KEY`: the media bucket, the same
 *   one the API reads (the spike's names).
 */
export const RELAY_ENV = {
  liveBackend: "LIVE_BACKEND",
  publicUrl: "RELAY_PUBLIC_URL",
  internalUrl: "RELAY_INTERNAL_URL",
  secret: "RELAY_SECRET",
  apiUrl: "RELAY_API_URL",
  httpPort: "RELAY_HTTP_PORT",
  mediaPort: "RELAY_MEDIA_PORT",
  listenIps: "RELAY_LISTEN_IPS",
  announcedAddress: "RELAY_ANNOUNCED_ADDRESS",
  s3Endpoint: "RELAY_S3_ENDPOINT",
  s3Region: "RELAY_S3_REGION",
  s3Bucket: "RELAY_S3_BUCKET",
  s3AccessKey: "RELAY_S3_ACCESS_KEY",
  s3SecretKey: "RELAY_S3_SECRET_KEY",
} as const;

export const LiveBackend = Schema.Literals(["livekit", "relay"]);
export type LiveBackend = typeof LiveBackend.Type;

/** What `LIVE_BACKEND` says. Unset or empty is LiveKit; anything unknown is undefined, which the API refuses to start on. */
export const parseLiveBackend = (value: string | undefined): LiveBackend | undefined => {
  if (value === undefined || value.trim() === "") return "livekit";
  const name = value.trim().toLowerCase();
  return name === "livekit" || name === "relay" ? name : undefined;
};

/** The shortest secret either side accepts. */
export const RELAY_SECRET_MIN_LENGTH = 32;

/** The page's WebSocket, under the relay's public address. */
export const RELAY_SIGNAL_PATH = "/v1/signal";
/** Where OBS posts its WHIP offer, under the relay's public address. */
export const RELAY_WHIP_PATH = "/v1/whip";
/** Where the relay posts its callbacks, on the API. Beside `LIVEKIT_WEBHOOK_PATH`. */
export const RELAY_CALLBACK_PATH = "/api/webhooks/relay";

const withoutTrailingSlash = (url: string): string => url.replace(/\/+$/, "");

/** `RelayJoin.url`: `https://relay.example.com` becomes `wss://relay.example.com/v1/signal`. */
export const relaySignalUrl = (publicUrl: string): string =>
  `${withoutTrailingSlash(publicUrl).replace(/^http/i, "ws")}${RELAY_SIGNAL_PATH}`;

/** `CompanionFeed.whipUrl`: OBS's WHIP "Server" setting. */
export const relayWhipUrl = (publicUrl: string): string => `${withoutTrailingSlash(publicUrl)}${RELAY_WHIP_PATH}`;

// ---- The source vocabulary -----------------------------------------------------

/**
 * What a track is. One set of names for the page, the relay, the
 * recordings and the API:
 *
 * - `camera`: a person's webcam (picture).
 * - `mic`: a person's microphone (sound).
 * - `game`: a game's picture, from a capture card, a shared screen or OBS.
 * - `game-audio`: a game's sound, from a shared screen or OBS.
 */
export const RelaySource = Schema.Literals(["camera", "mic", "game", "game-audio"]);
export type RelaySource = typeof RelaySource.Type;

/**
 * Where a track comes from:
 *
 * - `device`: a camera, microphone or capture card the browser opened.
 * - `screen`: the browser's screen share.
 * - `obs`: OBS, over WHIP.
 */
export const RelayOrigin = Schema.Literals(["device", "screen", "obs"]);
export type RelayOrigin = typeof RelayOrigin.Type;

export type RelayMedia = "video" | "audio";

/** Picture or sound. The `kind` of a `produce` request must agree with this. */
export const mediaOfSource = (source: RelaySource): RelayMedia =>
  source === "camera" || source === "game" ? "video" : "audio";

/** The existing `TrackKind` of a source: both halves of a game feed are `game`. */
export const trackKindOfSource = (source: RelaySource): TrackKind =>
  source === "camera" ? "camera" : source === "mic" ? "mic" : "game";

/**
 * The pairs that exist. A capture card's sound (`game-audio` from a
 * `device`) is not published today (D27) and is refused until it is given
 * a meaning; cameras and microphones only come from devices.
 */
export const isRelaySourceAllowed = (source: RelaySource, origin: RelayOrigin): boolean => {
  if (source === "camera" || source === "mic") return origin === "device";
  if (source === "game") return true;
  return origin === "screen" || origin === "obs";
};

/**
 * A track's feed and label, from what it is and whose it is. The relay
 * calls this once, when the track is published, and the result travels with
 * the track everywhere (presence, callbacks, manifests), so nobody else has
 * to work a label out.
 *
 * - `feed` is the game feed a track is part of: what the person typed for a
 *   capture card (or "Game"), "<name>'s screen" for a screen share, the
 *   token's label for OBS. Absent for cameras and microphones. A peer's
 *   `game` and `game-audio` tracks with the same `feed` and origin are one
 *   feed's picture and sound.
 * - `label` is what the room and the recording call the track: the owner's
 *   name for a camera or microphone, the feed for its picture, and
 *   "<feed> audio" for its sound.
 *
 * These are the labels `feedLabelOf` and `feedOfTrack` give on the LiveKit
 * path (`liveKitTrackOf` and the tests hold the two together).
 */
export const describeRelayTrack = (input: {
  readonly source: RelaySource;
  readonly origin: RelayOrigin;
  readonly ownerName: string;
  /** What the person typed (a capture card) or the WHIP token's label (OBS). Ignored otherwise. */
  readonly label?: string | undefined;
}): { readonly feed?: string; readonly label: string } => {
  if (input.source === "camera" || input.source === "mic") return { label: input.ownerName };
  const feed = input.origin === "screen" ? `${input.ownerName}'s screen` : input.label?.trim() || DEFAULT_FEED_LABEL;
  return { feed, label: input.source === "game" ? feed : `${feed} audio` };
};

/**
 * The same track in LiveKit's words, for the page's `RoomTrack` (`source`
 * and `name`). With these, `feedKindOf`, `feedLabelOf` and `feedOfTrack` in
 * `live.ts`, and everything in the page's `feeds.ts`, give the same answers
 * for a relay track as for a LiveKit one.
 */
export const liveKitTrackOf = (track: {
  readonly source: RelaySource;
  readonly origin: RelayOrigin;
  readonly feed?: string | undefined;
}): { readonly source: string; readonly name: string } => {
  const video = mediaOfSource(track.source) === "video";
  if (track.source === "camera") return { source: "camera", name: "" };
  if (track.source === "mic") return { source: "microphone", name: "" };
  if (track.origin === "screen") return { source: video ? "screen_share" : "screen_share_audio", name: "" };
  // A capture card or OBS: a camera (or microphone) named after its feed.
  return { source: video ? "camera" : "microphone", name: gameTrackName(track.feed ?? DEFAULT_FEED_LABEL) };
};

/**
 * A peer is one connection that publishes or watches: a person's browser,
 * or one feed from OBS. Its id is what the page calls an identity: the
 * user's id for a person, `feed:<user id>:<feed id>` for a feed
 * (`feedIdentity`), so `isFeedIdentity` and `ownerOfIdentity` keep working.
 * A user is in a room once; a second join by the same user takes the first
 * one's place.
 */
export const relayPeerId = (claims: { readonly userId: string; readonly feedId?: string | undefined }): string =>
  claims.feedId === undefined ? claims.userId : feedIdentity(claims.userId, claims.feedId);

const UnixMs = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

/**
 * One published track, as everyone in the room sees it. `id` is the
 * mediasoup producer's id, which is a random UUID, and it is also the id
 * of the feed and of the recorded track in the session's events.
 */
export const RelayTrack = Schema.Struct({
  id: Id,
  peerId: Schema.String,
  source: RelaySource,
  origin: RelayOrigin,
  /** See `describeRelayTrack`. */
  feed: Schema.optionalKey(Schema.String),
  label: Schema.String,
  /** The publisher switched it off for now (camera off, microphone muted). The track stays published. */
  paused: Schema.Boolean,
});
export type RelayTrack = typeof RelayTrack.Type;

export const RelayPeer = Schema.Struct({
  /** `relayPeerId`. */
  id: Schema.String,
  /** The person, or the feed's owner. */
  userId: Schema.String,
  /** The person's name, or the feed owner's name. */
  name: Schema.String,
  kind: Schema.Literals(["person", "feed"]),
  tracks: Schema.Array(RelayTrack),
});
export type RelayPeer = typeof RelayPeer.Type;

// ---- Tokens --------------------------------------------------------------------

/**
 * A token is `<claims>.<signature>`: the claims as JSON in base64url, a
 * dot, and an HMAC-SHA256 in base64url over
 * `smash-clips/relay/token/<claims in base64url>` with the shared secret
 * (the same shape as the companion's codes, D29). It is stateless: the
 * relay checks it with `verifyRelayToken` and looks nothing up.
 *
 * There are two kinds, told apart by the `kind` claim, and a token of one
 * kind is refused where the other is asked for.
 */

/** How long a page token works for. It is only needed to open the socket; reconnecting uses the `resume` key. */
export const RELAY_PAGE_TOKEN_SECONDS = 120;
/**
 * How long a WHIP token works for. OBS may reconnect all night with the
 * key it was given, so this outlives the longest night. What really ends
 * it is the room being closed, or the feed being removed.
 */
export const RELAY_WHIP_TOKEN_SECONDS = 24 * 60 * 60;

/**
 * The page's token: who is joining which room and what they may do. Sent as
 * the first message on the socket. The API makes one in `POST /api/live/join`.
 */
export const RelayPageClaims = Schema.Struct({
  v: Schema.Literal(RELAY_PROTOCOL_VERSION),
  kind: Schema.Literal("page"),
  /** The room, which is the session's id. */
  room: Id,
  userId: Schema.String.check(Schema.isMinLength(1)),
  /** The person's display name, as the room shows it and recordings are labelled. */
  name: Name,
  /** The sources this person may publish. Empty: they may only watch. */
  publish: Schema.Array(RelaySource),
  /** Whether they may receive other people's tracks. */
  watch: Schema.Boolean,
  /** When the token runs out, in Unix seconds. */
  exp: Schema.Int,
});
export type RelayPageClaims = typeof RelayPageClaims.Type;

/**
 * The token for one feed from OBS: the companion's `streamKey`, which OBS
 * sends as its WHIP bearer token. It says whose feed it is and what it is
 * called, so the label no longer travels in an identity (D29). The API
 * makes one when the companion trades its code in.
 */
export const RelayWhipClaims = Schema.Struct({
  v: Schema.Literal(RELAY_PROTOCOL_VERSION),
  kind: Schema.Literal("whip"),
  room: Id,
  /** The owner: the person who pressed "Go live with OBS". */
  userId: Schema.String.check(Schema.isMinLength(1)),
  /** The owner's display name. */
  name: Name,
  /** A random id for this feed, chosen by the API. The feed's peer id is `feed:<userId>:<feedId>`. */
  feedId: Id,
  /** What the feed is called, e.g. the game's name. */
  label: Name,
  exp: Schema.Int,
});
export type RelayWhipClaims = typeof RelayWhipClaims.Type;

export const RelayTokenClaims = Schema.Union([RelayPageClaims, RelayWhipClaims]);
export type RelayTokenClaims = typeof RelayTokenClaims.Type;
export type RelayTokenKind = RelayTokenClaims["kind"];

/** Everything a person can be allowed to publish from the page. */
export const ALL_RELAY_SOURCES: ReadonlyArray<RelaySource> = ["camera", "mic", "game", "game-audio"];

const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** The bytes of a base64url string, or undefined when it is not one. */
const fromBase64Url = (text: string): Uint8Array<ArrayBuffer> | undefined => {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
};

// Web Crypto, so the same code runs in Node (the API, the relay) and would
// run in a browser, and `@smash-clips/core` imports nothing from Node.
const hmacKey = (secret: string): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

const hmac = async (secret: string, message: string): Promise<string> =>
  toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), utf8(message))));

/** Checks a signature in constant time (Web Crypto's `verify` compares that way). */
const hmacMatches = async (secret: string, message: string, signature: string): Promise<boolean> => {
  const given = fromBase64Url(signature);
  if (given === undefined || given.length !== 32) return false;
  return crypto.subtle.verify("HMAC", await hmacKey(secret), given, utf8(message));
};

const tokenMessage = (body: string): string => `smash-clips/relay/token/${body}`;

/** What `signRelayToken` is given: the claims without the version and the expiry, which it fills in. */
export type RelayTokenInput =
  | {
      readonly kind: "page";
      readonly room: string;
      readonly userId: string;
      readonly name: string;
      readonly publish: ReadonlyArray<RelaySource>;
      readonly watch: boolean;
    }
  | {
      readonly kind: "whip";
      readonly room: string;
      readonly userId: string;
      readonly name: string;
      readonly feedId: string;
      readonly label: string;
    };

/**
 * Sign a token. Called by the API only. `lifeSeconds` defaults to the
 * kind's own (`RELAY_PAGE_TOKEN_SECONDS`, `RELAY_WHIP_TOKEN_SECONDS`).
 */
export const signRelayToken = async (
  secret: string,
  claims: RelayTokenInput,
  nowMs: number,
  lifeSeconds: number = claims.kind === "page" ? RELAY_PAGE_TOKEN_SECONDS : RELAY_WHIP_TOKEN_SECONDS,
): Promise<string> => {
  const full = { ...claims, v: RELAY_PROTOCOL_VERSION, exp: Math.floor(nowMs / 1000) + lifeSeconds };
  // Encoding checks the claims, so a token that would not verify is never signed.
  const body = toBase64Url(utf8(JSON.stringify(Schema.encodeUnknownSync(RelayTokenClaims)(full))));
  return `${body}.${await hmac(secret, tokenMessage(body))}`;
};

/**
 * Why a token was refused:
 * - `malformed`: not `<claims>.<signature>`, or the claims are not ours.
 * - `bad-signature`: not signed with this secret, or changed since.
 * - `wrong-kind`: a real token of the other kind.
 * - `expired`: its time has run out.
 */
export type RelayTokenRefusal = "malformed" | "bad-signature" | "wrong-kind" | "expired";

export type RelayTokenResult<K extends RelayTokenKind> =
  | { readonly ok: true; readonly claims: Extract<RelayTokenClaims, { kind: K }> }
  | { readonly ok: false; readonly reason: RelayTokenRefusal };

/**
 * Check a token. Called by the relay: with `"page"` for the socket's `join`,
 * with `"whip"` for a WHIP request's bearer. Nothing is read from the claims
 * until the signature has been checked.
 */
export const verifyRelayToken = async <K extends RelayTokenKind>(
  secret: string,
  token: string,
  kind: K,
  nowMs: number,
): Promise<RelayTokenResult<K>> => {
  const dot = token.indexOf(".");
  if (dot <= 0 || token.indexOf(".", dot + 1) >= 0) return { ok: false, reason: "malformed" };
  const body = token.slice(0, dot);
  if (!(await hmacMatches(secret, tokenMessage(body), token.slice(dot + 1)))) return { ok: false, reason: "bad-signature" };
  const bytes = fromBase64Url(body);
  if (bytes === undefined) return { ok: false, reason: "malformed" };
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const decoded = Schema.decodeUnknownOption(RelayTokenClaims)(json);
  if (decoded._tag === "None") return { ok: false, reason: "malformed" };
  const claims = decoded.value;
  if (claims.kind !== kind) return { ok: false, reason: "wrong-kind" };
  if (claims.exp * 1000 <= nowMs) return { ok: false, reason: "expired" };
  return { ok: true, claims: claims as Extract<RelayTokenClaims, { kind: K }> };
};

// ---- Signed requests between the API and the relay ------------------------------

/**
 * Callbacks (relay -> API) and commands (API -> relay) are plain HTTP
 * requests with one extra header:
 *
 *   X-Relay-Signature: t=<Unix milliseconds>,v1=<signature>
 *
 * The signature is an HMAC-SHA256 in base64url, with the shared secret, over
 *
 *   smash-clips/relay/<direction>/<t>.<METHOD> <path and query>\n<body>
 *
 * where the body is the exact bytes sent (empty for none). The direction
 * (`callback` or `command`) is part of what is signed, so a callback can
 * never be replayed as a command. A request is refused with 401 when the
 * header is missing, the signature does not match, or `t` is more than
 * `RELAY_SIGNATURE_TOLERANCE_SECONDS` from the receiver's clock. A request
 * replayed inside that window does no harm: every callback and every
 * command may be handled twice.
 */
export const RELAY_SIGNATURE_HEADER = "x-relay-signature";
export const RELAY_SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

export type RelayDirection = "callback" | "command";

export interface RelaySignedRequest {
  readonly direction: RelayDirection;
  /** Any case; signed in upper case. */
  readonly method: string;
  /** The path and query as sent, e.g. `/v1/rooms/<room>/close`. */
  readonly path: string;
  /** The exact body, or the empty string. */
  readonly body: string;
}

const requestMessage = (request: RelaySignedRequest, t: number): string =>
  `smash-clips/relay/${request.direction}/${t}.${request.method.toUpperCase()} ${request.path}\n${request.body}`;

/** The value of the `X-Relay-Signature` header for a request sent now. */
export const signRelayRequest = async (secret: string, request: RelaySignedRequest, nowMs: number): Promise<string> => {
  const t = Math.floor(nowMs);
  return `t=${t},v1=${await hmac(secret, requestMessage(request, t))}`;
};

/** Whether a received request carries a good signature, made recently. */
export const verifyRelayRequest = async (
  secret: string,
  request: RelaySignedRequest,
  header: string | undefined,
  nowMs: number,
): Promise<boolean> => {
  const match = /^t=(\d{1,16}),v1=([A-Za-z0-9_-]+)$/.exec(header?.trim() ?? "");
  if (!match) return false;
  const t = Number(match[1]);
  if (!(await hmacMatches(secret, requestMessage(request, t), match[2]!))) return false;
  return Math.abs(nowMs - t) <= RELAY_SIGNATURE_TOLERANCE_SECONDS * 1000;
};

// ---- The page's signalling -------------------------------------------------------

/**
 * The room page and the relay talk over one WebSocket,
 * `wss://<relay>/v1/signal` (`RelayJoin.url`), in JSON text messages:
 *
 *   page  -> relay  { type: "request", id, method, data }
 *   relay -> page   { type: "response", id, ok: true, data }
 *                   { type: "response", id, ok: false, error: { code, message } }
 *   relay -> page   { type: "notification", event, data }
 *
 * `id` is a number the page chooses, different for every request on a
 * socket; the answer carries it back. Answers may arrive in any order.
 *
 * The first request must be `join`. Its answer has everything the page
 * needs to start: mediasoup's router capabilities and the room as it is
 * right now. From then on the relay sends a notification for every change,
 * in the order the changes happened, so the page's picture of the room is
 * the snapshot with the notifications applied.
 *
 * WHY PRESENCE COMES FROM THE RELAY. mediasoup has no participants, so
 * somebody has to keep the list. The relay is the one that knows the moment
 * a socket opens, a track is published or a connection dies, and the page
 * already holds a socket to it. Going through the API would mean a second
 * socket and every change arriving a callback later. The names in the list
 * are still the API's: they come out of the tokens it signed.
 *
 * Who is in the room: every peer that has joined and not left, and every
 * feed from OBS that is streaming. A peer with no tracks is a person who
 * is only watching.
 *
 * LOSING THE SOCKET. Media does not flow over the socket, so a socket that
 * drops takes nothing with it at first. The relay keeps the peer, its
 * transports and its tracks for `RELAY_PEER_GRACE_SECONDS`. The page opens
 * a new socket and sends `join` with the `resume` key from its first
 * answer; the answer is a fresh snapshot and everything carries on, with
 * the same track ids and the same recordings. After the grace time the
 * relay drops the peer (tracks end with reason `lost`) and the key stops
 * working: the page reports `lost` and has to ask the API for a new token.
 * The page sends `ping` every `RELAY_PING_SECONDS`; a socket that has been
 * silent for three times that is treated as dropped by both sides.
 *
 * Calling `leave`, or closing the tab, is not losing the socket: `leave`
 * drops the peer at once.
 *
 * MAPPING TO THE PAGE'S `LiveRoom` (`apps/web/src/features/live/room.ts`):
 * `connect` is `join`; `setCamera`, `setMicrophone`, `publishCaptureCard`
 * and `shareScreen` are `createTransport` (once), `connectTransport` and
 * `produce`; off and on again are `pauseTrack` and `resumeTrack`;
 * `stopFeed` is `closeTrack` (for a screen share, its sound too);
 * `setSubscribed` is `consume` then `resumeConsumer`, or `closeConsumer`;
 * `disconnect` is `leave`. `RoomPerson` is a `RelayPeer`, `RoomTrack` a
 * `RelayTrack` put through `liveKitTrackOf` (`sid` is the id, `muted` is
 * `paused`); `speaking` is the `speaking` notification; `EndReason` is
 * `ended` (closed, removed, elsewhere), `leave` (left) or a resume that
 * failed (lost). Volume, attaching to an element and the browser's audio
 * block are the page's own business.
 */

/** How long a peer whose socket dropped is kept, in seconds. */
export const RELAY_PEER_GRACE_SECONDS = 15;
/** How often the page sends `ping`, in seconds. */
export const RELAY_PING_SECONDS = 10;

/**
 * A value that belongs to mediasoup (RTP capabilities and parameters, ICE
 * and DTLS parameters). It is passed between `mediasoup-client` and
 * `mediasoup` exactly as they produce it; this contract does not look inside.
 */
const Mediasoup = Schema.Record(Schema.String, Schema.Unknown);

/** What a refused request says. */
export const RelayErrorCode = Schema.Literals([
  /** The token or resume key is not good: bad signature, wrong kind, unknown key. Ask the API for a new token. */
  "unauthorized",
  /** The token has run out. Ask the API for a new one. */
  "expired",
  /** The relay does not speak the page's protocol version. Reload the page. */
  "version",
  /** The room is not open: never opened, closing or closed. */
  "no-room",
  /** A request other than `join` was sent first, or `join` was sent twice. */
  "not-joined",
  /** The token does not allow this (publishing that source, watching). */
  "forbidden",
  /** No such transport, track or consumer, or it is not this peer's. */
  "not-found",
  /** The request is not well formed, or mediasoup refused its parameters (e.g. a codec that cannot be consumed). */
  "invalid",
  /** The relay failed. Trying again may work. */
  "internal",
]);
export type RelayErrorCode = typeof RelayErrorCode.Type;

export const RelayError = Schema.Struct({ code: RelayErrorCode, message: Schema.String });
export type RelayError = typeof RelayError.Type;

/** The room as it is at one moment. */
export const RelayRoomSnapshot = Schema.Struct({
  /** Everyone in the room, the asking peer included. */
  peers: Schema.Array(RelayPeer),
  /** The peers who are speaking right now, by id. */
  speaking: Schema.Array(Schema.String),
});
export type RelayRoomSnapshot = typeof RelayRoomSnapshot.Type;

const Empty = Schema.Struct({});

/**
 * Every request, by method: what the page sends (`data`) and what a good
 * answer carries (`result`).
 */
export const RelayMethods = {
  /**
   * Enter the room. `token` is the page token from the API; on a new socket
   * after a drop, send `resume` instead (the key from the first answer).
   * Exactly one of the two. A second join by the same user with a token
   * takes the first one's place: the older connection is told `ended` with
   * `elsewhere` and its tracks end.
   */
  join: {
    data: Schema.Struct({
      version: Schema.Int,
      token: Schema.optionalKey(Schema.String),
      resume: Schema.optionalKey(Schema.String),
    }),
    result: Schema.Struct({
      /** The asking peer's own id (the user's id). */
      peerId: Schema.String,
      /** The key that lets a new socket take this peer over. Secret; never shown or logged. */
      resume: Schema.String,
      /** For `Device.load` in mediasoup-client. */
      routerRtpCapabilities: Mediasoup,
      /** What the token allows, so the page can hide what would be refused. */
      publish: Schema.Array(RelaySource),
      watch: Schema.Boolean,
      room: RelayRoomSnapshot,
    }),
  },
  /** Nothing happens. Proves the socket is alive, in both directions. */
  ping: { data: Empty, result: Empty },
  /**
   * Make a WebRTC transport: one to send on (made when the person first
   * publishes) and one to receive on (made when they first watch). The
   * answer is what mediasoup-client's `createSendTransport` or
   * `createRecvTransport` takes.
   */
  createTransport: {
    data: Schema.Struct({ direction: Schema.Literals(["send", "recv"]) }),
    result: Schema.Struct({
      transportId: Schema.String,
      iceParameters: Mediasoup,
      iceCandidates: Schema.Array(Mediasoup),
      dtlsParameters: Mediasoup,
    }),
  },
  /** mediasoup-client's `connect` event on a transport. */
  connectTransport: {
    data: Schema.Struct({ transportId: Schema.String, dtlsParameters: Mediasoup }),
    result: Empty,
  },
  /** New ICE parameters for a transport whose connection failed (a changed network). */
  restartIce: {
    data: Schema.Struct({ transportId: Schema.String }),
    result: Schema.Struct({ iceParameters: Mediasoup }),
  },
  /**
   * Publish a track: mediasoup-client's `produce` event on the send
   * transport, with what the track is. `kind` must be `mediaOfSource(source)`,
   * the pair must pass `isRelaySourceAllowed` (never `obs`), and the token
   * must allow the source. `label` is what the person typed for a capture
   * card and is ignored for anything else. Everyone else is told
   * `trackStarted`; the asking page gets the id here and no notification.
   */
  produce: {
    data: Schema.Struct({
      transportId: Schema.String,
      kind: Schema.Literals(["audio", "video"]),
      rtpParameters: Mediasoup,
      source: RelaySource,
      origin: RelayOrigin,
      label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))),
    }),
    result: Schema.Struct({ track: RelayTrack }),
  },
  /** Switch one of our own tracks off for now: camera off, microphone muted. It stays published and recorded as a gap. */
  pauseTrack: { data: Schema.Struct({ trackId: Id }), result: Empty },
  resumeTrack: { data: Schema.Struct({ trackId: Id }), result: Empty },
  /** Stop publishing one of our own tracks for good. */
  closeTrack: { data: Schema.Struct({ trackId: Id }), result: Empty },
  /**
   * Start receiving someone's track on the receive transport. Nothing is
   * received that was not asked for. The answer is what mediasoup-client's
   * `consume` takes. The consumer starts paused: call `resumeConsumer` once
   * the page has it. When the track ends (`trackEnded`) the relay closes
   * its consumers; the page closes its side on that notification.
   */
  consume: {
    data: Schema.Struct({ transportId: Schema.String, trackId: Id, rtpCapabilities: Mediasoup }),
    result: Schema.Struct({
      consumerId: Schema.String,
      trackId: Id,
      kind: Schema.Literals(["audio", "video"]),
      rtpParameters: Mediasoup,
    }),
  },
  resumeConsumer: { data: Schema.Struct({ consumerId: Schema.String }), result: Empty },
  /** Stop the flow of a track without giving the consumer up (a tile scrolled out of view). */
  pauseConsumer: { data: Schema.Struct({ consumerId: Schema.String }), result: Empty },
  /** Stop receiving a track. */
  closeConsumer: { data: Schema.Struct({ consumerId: Schema.String }), result: Empty },
  /**
   * For a track sent in several sizes (simulcast): the largest this page
   * wants. Layer 0 is the smallest. Ignored for a track sent in one size.
   */
  setPreferredLayers: {
    data: Schema.Struct({
      consumerId: Schema.String,
      spatialLayer: Schema.Int,
      temporalLayer: Schema.optionalKey(Schema.Int),
    }),
    result: Empty,
  },
  /** Leave the room. Our tracks end at once and the relay closes the socket. */
  leave: { data: Empty, result: Empty },
} as const;

export type RelayMethod = keyof typeof RelayMethods;
export type RelayRequestData<M extends RelayMethod> = (typeof RelayMethods)[M]["data"]["Type"];
export type RelayResult<M extends RelayMethod> = (typeof RelayMethods)[M]["result"]["Type"];

const requestOf = <M extends RelayMethod>(method: M) =>
  Schema.Struct({
    type: Schema.Literal("request"),
    id: Schema.Int,
    method: Schema.Literal(method),
    data: RelayMethods[method].data as (typeof RelayMethods)[M]["data"],
  });

/** A message from the page: one request. The relay decodes every incoming message with this. */
export const RelayRequest = Schema.Union([
  requestOf("join"),
  requestOf("ping"),
  requestOf("createTransport"),
  requestOf("connectTransport"),
  requestOf("restartIce"),
  requestOf("produce"),
  requestOf("pauseTrack"),
  requestOf("resumeTrack"),
  requestOf("closeTrack"),
  requestOf("consume"),
  requestOf("resumeConsumer"),
  requestOf("pauseConsumer"),
  requestOf("closeConsumer"),
  requestOf("setPreferredLayers"),
  requestOf("leave"),
]);
export type RelayRequest = typeof RelayRequest.Type;

/**
 * The answer to a request. `data` is decoded with the method's own
 * `RelayMethods[method].result` by whoever sent the request, since only
 * they know which method the id belonged to.
 */
export const RelayResponse = Schema.Union([
  Schema.Struct({ type: Schema.Literal("response"), id: Schema.Int, ok: Schema.Literal(true), data: Schema.Unknown }),
  Schema.Struct({ type: Schema.Literal("response"), id: Schema.Int, ok: Schema.Literal(false), error: RelayError }),
]);
export type RelayResponse = typeof RelayResponse.Type;

/**
 * Why the relay ended our stay. After this notification it closes the socket,
 * and the `resume` key no longer works.
 * - `closed`: the room was closed for everyone (the night was stopped).
 * - `removed`: the API removed this peer.
 * - `elsewhere`: the same user joined from another tab or device.
 */
export const RelayEndedReason = Schema.Literals(["closed", "removed", "elsewhere"]);
export type RelayEndedReason = typeof RelayEndedReason.Type;

const notificationOf = <E extends string, D extends Schema.Top>(event: E, data: D) =>
  Schema.Struct({ type: Schema.Literal("notification"), event: Schema.Literal(event), data });

/**
 * What the relay tells the page without being asked. A page never gets a
 * notification about a change it made itself with a request (its own
 * `produce`, `pauseTrack`, `closeTrack`); the answer is its news.
 */
export const RelayNotification = Schema.Union([
  /** Someone entered, or a feed from OBS started streaming. `peer.tracks` is what they publish at that moment (usually nothing yet); the rest follow as `trackStarted`. */
  notificationOf("peerJoined", Schema.Struct({ peer: RelayPeer })),
  /** Someone left or was dropped. Their tracks have ended; no `trackEnded` is sent for each. */
  notificationOf("peerLeft", Schema.Struct({ peerId: Schema.String })),
  notificationOf("trackStarted", Schema.Struct({ track: RelayTrack })),
  /** A track ended. The relay has closed this page's consumer of it, if it had one. */
  notificationOf("trackEnded", Schema.Struct({ peerId: Schema.String, trackId: Id })),
  /** A track was switched off or on again by its publisher. */
  notificationOf("trackPaused", Schema.Struct({ trackId: Id, paused: Schema.Boolean })),
  /** The whole list of peers who are speaking now; it replaces the one before. */
  notificationOf("speaking", Schema.Struct({ peerIds: Schema.Array(Schema.String) })),
  notificationOf("ended", Schema.Struct({ reason: RelayEndedReason })),
]);
export type RelayNotification = typeof RelayNotification.Type;

/** A message from the relay. The page decodes every incoming message with this, and drops what does not decode. */
export const RelayServerMessage = Schema.Union([...RelayResponse.members, ...RelayNotification.members]);
export type RelayServerMessage = typeof RelayServerMessage.Type;

// ---- OBS: WHIP -------------------------------------------------------------------

/**
 * A feed from OBS, as the relay serves it. The companion's contract
 * (`companion.ts`) is unchanged: `CompanionFeed.whipUrl` is
 * `relayWhipUrl(RELAY_PUBLIC_URL)` and `CompanionFeed.streamKey` is a WHIP
 * token (`RelayWhipClaims`).
 *
 *   POST <whipUrl>            Authorization: Bearer <WHIP token>
 *                             Content-Type: application/sdp, the offer
 *     201  the answer as application/sdp, and `Location: /v1/whip/<resource>`
 *     400  the offer has neither Opus nor H.264
 *     401  the token is not good (`verifyRelayToken` refused it)
 *     403  this feed was removed (the person stopped it, or an admin did)
 *     404  the token's room is not open (the night is over)
 *   DELETE <Location>         same bearer: OBS stopped. 200, also when already gone.
 *   PATCH  <Location>         trickle ICE: 204, nothing to do.
 *
 * The feed joins the token's room as a peer of kind `feed` with id
 * `feed:<userId>:<feedId>` and the owner's name, publishing `game` (and
 * `game-audio` when OBS sends sound) with origin `obs` and the token's
 * label. A second POST with the same token replaces the first (OBS
 * reconnecting): the old tracks end with reason `replaced`.
 *
 * The API stops a feed with the remove-peer command; the relay then refuses
 * that `feedId` for as long as the room stays open.
 */
export const whipResourcePath = (resource: string): string => `${RELAY_WHIP_PATH}/${encodeURIComponent(resource)}`;

// ---- What the relay knows about a track ---------------------------------------------

/** What was agreed for a track's media. */
export const RelayCodec = Schema.Struct({
  /** `video/H264` or `audio/opus`. */
  mimeType: Schema.String,
  clockRate: Schema.Int,
  /** Sound only. */
  channels: Schema.optionalKey(Schema.Int),
  /** H.264 only, as negotiated, e.g. `42e01f`. */
  profileLevelId: Schema.optionalKey(Schema.String),
});
export type RelayCodec = typeof RelayCodec.Type;

/**
 * Everything the relay knows about one track when it starts. This is what
 * the API files (`FeedPublished`) and what is written next to the media.
 */
export const RelayTrackFacts = Schema.Struct({
  /** The track's id, a UUID. Use it as the feed's id and the recorded track's id. */
  id: Id,
  room: Id,
  peerId: Schema.String,
  /** The person the track belongs to: the publisher, or the owner of a feed from OBS. */
  ownerUserId: Schema.String,
  /** Their display name, from the token. */
  ownerName: Schema.String,
  source: RelaySource,
  origin: RelayOrigin,
  feed: Schema.optionalKey(Schema.String),
  label: Schema.String,
  /** When the track was published. */
  startedAtMs: UnixMs,
  codec: RelayCodec,
  /** A picture's size, when the relay knows it (it is not in what a browser or OBS negotiates). */
  size: Schema.optionalKey(Schema.Struct({ width: Schema.Int, height: Schema.Int })),
  /** How many sizes the publisher sends. 1: no simulcast. */
  simulcastLayers: Schema.Int,
  /** The relay run that took the track in. See `RelayRun`. */
  run: Schema.String,
});
export type RelayTrackFacts = typeof RelayTrackFacts.Type;

/** Where a track's media is in the bucket while the night is on. All from `relayKeys`. */
export const RelayTrackStorage = Schema.Struct({
  /** `raw/<room>/tracks/<track>.json`: a `RelayTrackManifest`. */
  manifest: Schema.String,
  /** `raw/<room>/pcap/<run>/`: the room's packet log for this run, which holds this track's packets. */
  packetLogPrefix: Schema.String,
  /** `live/<room>/<track>/`: the track's live pieces. */
  livePrefix: Schema.String,
  /** `live/<room>/<track>/index/`: the prefix of the track's index of live pieces (`RelayLiveIndex` files, see `relayKeys`). */
  liveIndex: Schema.String,
});
export type RelayTrackStorage = typeof RelayTrackStorage.Type;

// ---- Storage layout -------------------------------------------------------------------

/**
 * A relay run: one life of the relay process. It is the process's start
 * time in Unix milliseconds as 13 digits, so runs sort by time as text. It
 * is in every callback and every room answer; a run the API has not seen
 * before means the relay restarted.
 */
export const RelayRun = Schema.String.check(Schema.isPattern(/^\d{13}$/));
export type RelayRun = typeof RelayRun.Type;

export const relayRunAt = (startedAtMs: number): string => String(Math.floor(startedAtMs)).padStart(13, "0");

const digits = (n: number, width: number): string => String(n).padStart(width, "0");

/** The MIME types of the per-track files: H.264 or Opus in fragmented MP4. */
export const RELAY_VIDEO_MIME = "video/mp4";
export const RELAY_AUDIO_MIME = "audio/mp4";

/**
 * Every object the relay writes, in the media bucket the API already
 * reads. The room's name is the session's id, so `raw/<room>/` is the
 * session's raw prefix as it is with LiveKit.
 *
 *   raw/<room>/pcap/<run>/000001.pcap ...   the packet log: every track's RTP as it arrived, a
 *                                            complete pcap file every 2 s, numbered from 1 per run
 *   raw/<room>/tracks/<track>.json          a RelayTrackManifest, written when the track starts,
 *                                            every 30 s while it runs and when it ends
 *   raw/<room>/files/<track>.mp4            the track as one file, made from the packet log when
 *                                            the room is closed: the recording assembly reads
 *   raw/<room>/recorded.json                the body of the `room-closed` callback, written last;
 *                                            its presence means the room is finished
 *   live/<room>/<track>/<part>/00000.m4s    the live recorder's init piece of a part
 *   live/<room>/<track>/<part>/00001.m4s .. pieces, each playable alone (init + one fragment)
 *   live/<room>/<track>/index/<ms>.json     the track's index of pieces, in files of at most
 *                                            RELAY_LIVE_INDEX_PIECES pieces (a RelayLiveIndex each),
 *                                            named after the Unix millisecond its first piece starts
 *                                            at, 13 digits. Only the newest is rewritten (every 2 s
 *                                            while the track is live); one that has a successor
 *                                            never changes again.
 *
 * THE LIVE INDEX IS IN FILES OF FIVE MINUTES (D45). The first relay wrote one
 * `index.json` per track and rewrote it whole every 2 s: after three hours
 * that is 5400 pieces and 650 KB per track, per write. Now what is rewritten
 * is bounded (150 pieces, under 30 KB), and a reader of a time range needs
 * one listing of the prefix and the two or three files `liveIndexFilesFor`
 * picks, however long the night. Pieces are listed in the order they were
 * uploaded, which is the order they were recorded in but for a late upload;
 * a reader puts them in order with `joinLiveIndexes`. Protocol version 1 was
 * never run with the single file outside tests, so the number did not change.
 *
 * The packet log is the record of the night (D40); the live pieces are for
 * reading a time range while the night is still on. A part is one run of
 * the live recorder's pipeline for a track, numbered from 1; a new part
 * begins when the recorder or the pipeline restarts.
 *
 * Deleting a session's media means deleting both `raw/<room>/` and
 * `live/<room>/` (`roomPrefixes`).
 */
export const relayKeys = {
  roomPrefixes: (room: string): ReadonlyArray<string> => [`raw/${room}/`, `live/${room}/`],
  packetLogPrefix: (room: string): string => `raw/${room}/pcap/`,
  packetLogRunPrefix: (room: string, run: string): string => `raw/${room}/pcap/${run}/`,
  packetLogPiece: (room: string, run: string, piece: number): string => `raw/${room}/pcap/${run}/${digits(piece, 6)}.pcap`,
  manifestPrefix: (room: string): string => `raw/${room}/tracks/`,
  manifest: (room: string, trackId: string): string => `raw/${room}/tracks/${trackId}.json`,
  filePrefix: (room: string): string => `raw/${room}/files/`,
  file: (room: string, trackId: string): string => `raw/${room}/files/${trackId}.mp4`,
  recorded: (room: string): string => `raw/${room}/recorded.json`,
  livePrefix: (room: string): string => `live/${room}/`,
  liveTrackPrefix: (room: string, trackId: string): string => `live/${room}/${trackId}/`,
  liveIndexPrefix: (room: string, trackId: string): string => `live/${room}/${trackId}/index/`,
  /** One file of a track's index: the one whose first piece starts at `firstPieceAtMs`. */
  liveIndexFile: (room: string, trackId: string, firstPieceAtMs: number): string =>
    `live/${room}/${trackId}/index/${digits(Math.max(0, Math.floor(firstPieceAtMs)), 13)}.json`,
  /** Piece 0 is the part's init piece. */
  livePiece: (room: string, trackId: string, part: number, piece: number): string =>
    `live/${room}/${trackId}/${part}/${digits(piece, 5)}.m4s`,
} as const;

/** Where a track's media is while the night is on, for the `track-started` callback and the room answer. */
export const relayTrackStorage = (track: { readonly room: string; readonly id: string; readonly run: string }): RelayTrackStorage => ({
  manifest: relayKeys.manifest(track.room, track.id),
  packetLogPrefix: relayKeys.packetLogRunPrefix(track.room, track.run),
  livePrefix: relayKeys.liveTrackPrefix(track.room, track.id),
  liveIndex: relayKeys.liveIndexPrefix(track.room, track.id),
});

/** The run and number of a packet-log piece, or undefined for a key that is not one. */
export const parsePacketLogKey = (key: string): { readonly room: string; readonly run: string; readonly piece: number } | undefined => {
  const match = /^raw\/([^/]+)\/pcap\/(\d{13})\/(\d{6})\.pcap$/.exec(key);
  return match ? { room: match[1]!, run: match[2]!, piece: Number(match[3]) } : undefined;
};

/**
 * What the bucket says about a track, at `relayKeys.manifest`. The relay
 * writes it for its own converter, which must be able to make a track's
 * file after a restart from the bucket alone. Times are Unix microseconds
 * on the relay's clock.
 */
export const RelayTrackManifest = Schema.Struct({
  version: Schema.Int,
  track: RelayTrackFacts,
  /** The made-up UDP port that marks this track's packets in the run's packet log. */
  logPort: Schema.Int,
  /** The payload type and SSRC of the track's packets in the log (mediasoup's, not the publisher's). */
  logged: Schema.Struct({ payloadType: Schema.Int, ssrc: Schema.optionalKey(Schema.Int) }),
  /** Arrival of the first and the latest packet. Absent until one arrives. */
  startedAtMicros: Schema.optionalKey(Schema.Finite),
  endedAtMicros: Schema.optionalKey(Schema.Finite),
  /** True once the track has ended and this is the last version. */
  ended: Schema.Boolean,
  packets: Schema.Int,
  lostPackets: Schema.Int,
  latePackets: Schema.Int,
});
export type RelayTrackManifest = typeof RelayTrackManifest.Type;

/** One live piece. Times are Unix **nanoseconds** on the relay's clock, as the recorder reports them. */
export const RelayLivePiece = Schema.Struct({
  key: Schema.String,
  /** True for a part's init piece, which holds no media. */
  init: Schema.Boolean,
  /** When the piece's first frame happened. Null for an init piece. */
  pts: Schema.NullOr(Schema.Finite),
  duration: Schema.Finite,
  bytes: Schema.Int,
});
export type RelayLivePiece = typeof RelayLivePiece.Type;

/** How many pieces one file of a track's live index holds at most: five minutes of two-second pieces. */
export const RELAY_LIVE_INDEX_PIECES = 150;

/**
 * One file of a track's index of live pieces, at `relayKeys.liveIndexFile`:
 * up to `RELAY_LIVE_INDEX_PIECES` pieces, in the order they were uploaded.
 * A part's init piece is listed in the file of the part's first piece.
 */
export const RelayLiveIndex = Schema.Struct({
  version: Schema.optionalKey(Schema.Int),
  track: Id,
  kind: Schema.Literals(["audio", "video"]),
  pieces: Schema.Array(RelayLivePiece),
});
export type RelayLiveIndex = typeof RelayLiveIndex.Type;

/** The part a live piece belongs to, from its key. */
const partOfPiece = (key: string): string | undefined => key.split("/").at(-2);

/** When the first piece of an index file starts, from its key; undefined for a key that is not one. */
export const parseLiveIndexKey = (
  key: string,
): { readonly room: string; readonly trackId: string; readonly firstPieceAtMs: number } | undefined => {
  const match = /^live\/([^/]+)\/([^/]+)\/index\/(\d{13})\.json$/.exec(key);
  return match ? { room: match[1]!, trackId: match[2]!, firstPieceAtMs: Number(match[3]) } : undefined;
};

/**
 * A piece can start a little before the file after its own does (a late
 * upload, or the last piece of a part running on by its own duration), so a
 * reader of a range also takes the files this close to it.
 */
export const RELAY_LIVE_INDEX_SLACK_MS = 10_000;

/**
 * Which of a track's index files a reader of `[fromMs, toMs]` needs, out of
 * a listing of `relayKeys.liveIndexPrefix`: the files whose pieces can
 * overlap the range, and always the newest one, which says how far the
 * track has got. In time order. Keys that are not index files are ignored.
 */
export const liveIndexFilesFor = (keys: ReadonlyArray<string>, fromMs: number, toMs: number): ReadonlyArray<string> => {
  const files = keys
    .flatMap((key) => {
      const parsed = parseLiveIndexKey(key);
      return parsed ? [{ key, at: parsed.firstPieceAtMs }] : [];
    })
    .sort((a, b) => a.at - b.at);
  return files
    .filter((file, i) => {
      const next = files[i + 1];
      if (next === undefined) return true;
      return next.at > fromMs - RELAY_LIVE_INDEX_SLACK_MS && file.at < toMs + RELAY_LIVE_INDEX_SLACK_MS;
    })
    .map((file) => file.key);
};

/** Where a piece sorts: by part, then by its number in the part. */
const pieceOrder = (key: string): number => {
  const [part = "0", name = "0"] = key.split("/").slice(-2);
  return Number(part) * 1e6 + Number(name.split(".")[0]);
};

/**
 * The pieces of several index files as one list, oldest first (by part and
 * number), none twice: what `livePiecesInRange` takes.
 */
export const joinLiveIndexes = (indexes: ReadonlyArray<Pick<RelayLiveIndex, "pieces">>): ReadonlyArray<RelayLivePiece> => {
  const byKey = new Map<string, RelayLivePiece>();
  for (const index of indexes) for (const piece of index.pieces) byKey.set(piece.key, piece);
  return [...byKey.values()].sort((a, b) => pieceOrder(a.key) - pieceOrder(b.key));
};

/**
 * The live pieces that overlap a time range, for reading part of a track
 * while the night is on (per-game processing, D39). A piece runs until the
 * next piece of its part starts, or for its own duration when it is the
 * part's last.
 */
export const livePiecesInRange = (
  pieces: ReadonlyArray<RelayLivePiece>,
  fromMs: number,
  toMs: number,
): ReadonlyArray<RelayLivePiece> =>
  pieces.filter((piece, i) => {
    if (piece.pts === null) return false;
    const startsMs = piece.pts / 1e6;
    const next = pieces[i + 1];
    const samePart = next !== undefined && partOfPiece(next.key) === partOfPiece(piece.key);
    const endsMs = samePart && next.pts !== null ? next.pts / 1e6 : startsMs + piece.duration / 1e6;
    return endsMs > fromMs && startsMs < toMs;
  });

/**
 * Where a track sits on its session's timeline, in seconds: its first
 * frame, after the session's time zero. Both are on the relay's clock. The
 * session's zero is the `startedAtMs` of the first track the API was told
 * of; callbacks can arrive out of order, so a track that turns out to
 * start a moment before zero is placed at zero.
 */
export const relayTrackOffsetSeconds = (sessionStartedAtMs: number, firstFrameAtMs: number): number =>
  Math.max(0, (firstFrameAtMs - sessionStartedAtMs) / 1000);

// ---- The relay's callbacks to the API ---------------------------------------------------

/**
 * The relay tells the API what happened with
 * `POST <RELAY_API_URL>/api/webhooks/relay`: a JSON `RelayCallback`,
 * signed (`signRelayRequest` with direction `callback`).
 *
 * Every callback has an `id` that names the fact, not the delivery: the
 * same fact always has the same id, however often it is sent and whichever
 * relay run sends it (`relayEventIds`). The API puts it in its idempotency
 * keys as `relay:<event id>:<command>` (`relayIdempotencyKey`), as it does
 * `livekit:<event id>:<command>`, so handling a callback twice changes
 * nothing.
 *
 * Delivery: the relay sends each callback until it is acknowledged, waiting
 * `RELAY_CALLBACK_RETRY` between tries, and gives each try
 * `RELAY_CALLBACK_TIMEOUT_SECONDS`. What the API's answer means
 * (`relayCallbackOutcome`):
 *
 *   2xx        acknowledged; never sent again. Also the answer for a
 *              duplicate, an event the API has no use for, and a room it
 *              does not know.
 *   400, 422   the API cannot read it and never will: dropped, logged loudly.
 *   anything else, or no answer (401, 5xx, a timeout)
 *              sent again. A 401 means the secrets differ, which someone
 *              has to fix; the relay keeps the callback meanwhile.
 *
 * Order is not promised: a retried callback can arrive after a later one.
 * The API therefore takes each callback as one fact and never relies on
 * having seen another first: `track-ended` for a track it has not heard of
 * is acknowledged and remembered or ignored, never an error.
 *
 * Callbacks waiting to be sent live in the relay's memory and are lost if
 * it dies. Nothing depends on them alone: `GET /v1/rooms/<room>` gives the
 * API every live track's facts again, and `room-closed` carries every
 * recorded track in full.
 */
const callbackOf = <E extends string, F extends Schema.Struct.Fields>(event: E, fields: F) =>
  Schema.Struct({
    version: Schema.Int,
    /** The fact's id. See `relayEventIds`. */
    id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    /** The relay run that is sending this. */
    run: RelayRun,
    event: Schema.Literal(event),
    ...fields,
  });

/** Why a track ended. */
export const RelayTrackEndReason = Schema.Literals([
  /** Its publisher stopped it (`closeTrack`, or OBS stopped streaming). */
  "stopped",
  /** Its publisher left the room. */
  "left",
  /** Its publisher's connection died and did not come back. */
  "lost",
  /** The same user joined again, or OBS reconnected with the same key. */
  "replaced",
  /** The API removed the peer. */
  "removed",
  /** The room was closed. */
  "room-closed",
]);
export type RelayTrackEndReason = typeof RelayTrackEndReason.Type;

/** One track's finished file, made from the packet log when the room was closed. */
export const RelayRecordedTrack = Schema.Struct({
  track: RelayTrackFacts,
  /** `raw/<room>/files/<track>.mp4`. */
  file: Schema.String,
  /** `RELAY_VIDEO_MIME` or `RELAY_AUDIO_MIME`. */
  mimeType: Schema.String,
  /** The first and last recorded moment. `TrackRecorded.startedAt` and `endedAt`. */
  firstFrameAtMs: UnixMs,
  lastFrameAtMs: UnixMs,
  bytes: Schema.Int,
});
export type RelayRecordedTrack = typeof RelayRecordedTrack.Type;

/** A track that left no file, and why (it never sent media, or its conversion failed). */
export const RelayUnrecordedTrack = Schema.Struct({ track: RelayTrackFacts, reason: Schema.String });
export type RelayUnrecordedTrack = typeof RelayUnrecordedTrack.Type;

export const RelayCallback = Schema.Union([
  /**
   * The relay process started. Every room and track of an earlier run is
   * gone from it: the API opens the rooms of nights still being recorded
   * again (`PUT`), and treats their earlier tracks as ended. Their media is
   * safe in the bucket and is made into files when the room is closed.
   */
  callbackOf("relay-started", { startedAtMs: UnixMs }),
  /** A track was published. The API starts the session if this is the room's first, and files the feed. */
  callbackOf("track-started", { room: Id, track: RelayTrackFacts, storage: RelayTrackStorage }),
  /** A track stopped. Its file does not exist yet; that comes with `room-closed`. */
  callbackOf("track-ended", { room: Id, trackId: Id, endedAtMs: UnixMs, reason: RelayTrackEndReason }),
  /**
   * The last peer left a room (people and feeds). The room stays open. The
   * API waits `RELAY_EMPTY_ROOM_SECONDS`, asks whether the room is still
   * empty, and closes it if so: that is how a night nobody stopped ends.
   */
  callbackOf("room-emptied", { room: Id, emptiedAtMs: UnixMs }),
  /**
   * A closed room is finished: every track that sent media is a file. This
   * one callback is enough to assemble the night from; it repeats every
   * track's facts so that nothing depends on an earlier callback having
   * arrived. The same body is at `raw/<room>/recorded.json`.
   */
  callbackOf("room-closed", {
    room: Id,
    closedAtMs: UnixMs,
    recorded: Schema.Array(RelayRecordedTrack),
    unrecorded: Schema.Array(RelayUnrecordedTrack),
  }),
]);
export type RelayCallback = typeof RelayCallback.Type;

/**
 * The id of each fact. Deterministic, so a relay that works a fact out a
 * second time (a retry, or a room finished from the bucket after a restart)
 * names it the same.
 */
export const relayEventIds = {
  relayStarted: (run: string): string => `relay:${run}:started`,
  trackStarted: (trackId: string): string => `track:${trackId}:started`,
  trackEnded: (trackId: string): string => `track:${trackId}:ended`,
  /** A room can empty more than once in a night, so the moment is part of the id. */
  roomEmptied: (room: string, emptiedAtMs: number): string => `room:${room}:emptied:${Math.floor(emptiedAtMs)}`,
  roomClosed: (room: string): string => `room:${room}:closed`,
} as const;

/** The API's idempotency key for one command caused by one callback. */
export const relayIdempotencyKey = (eventId: string, command: string): string => `relay:${eventId}:${command}`;

/** Waits between tries of one callback: the first, doubling, up to the longest. */
export const RELAY_CALLBACK_RETRY = { firstMs: 1000, factor: 2, longestMs: 30_000 } as const;
export const RELAY_CALLBACK_TIMEOUT_SECONDS = 10;

/** How long to wait before try number `attempt` (1 is the first retry). */
export const relayCallbackDelayMs = (attempt: number): number =>
  Math.min(RELAY_CALLBACK_RETRY.longestMs, RELAY_CALLBACK_RETRY.firstMs * RELAY_CALLBACK_RETRY.factor ** Math.max(0, attempt - 1));

/** What the relay does with a callback after the API answered with this status (undefined: no answer). */
export const relayCallbackOutcome = (status: number | undefined): "acknowledged" | "drop" | "retry" => {
  if (status === undefined) return "retry";
  if (status >= 200 && status < 300) return "acknowledged";
  if (status === 400 || status === 422) return "drop";
  return "retry";
};

/** How long a room may stay empty before the API closes it, in seconds (LiveKit's rooms did the same, D27). */
export const RELAY_EMPTY_ROOM_SECONDS = 5 * 60;
/**
 * How long the API waits for `room-closed` after a close before it sends
 * the close again, in seconds. Closing twice is harmless, and the second
 * one is what finishes a room whose relay died while making its files.
 */
export const RELAY_CLOSE_RESEND_SECONDS = 60;

// ---- The API's commands to the relay -------------------------------------------------------

/**
 * The API tells the relay what to do with plain HTTP under
 * `RELAY_INTERNAL_URL`, every request signed (`signRelayRequest` with
 * direction `command`; `GET /v1/health` alone needs no signature). Bodies
 * and answers are JSON. Every command may be sent twice.
 *
 *   GET    /v1/health                    200 RelayHealth
 *   GET    /v1/rooms                     200 RelayRoomList: the rooms that are open or closing
 *   PUT    /v1/rooms/<room>              200 RelayRoomState. Opens the room; one that is open stays
 *                                            as it is. 409 when the room is closing or finished
 *                                            (`recorded.json` exists): a night is never re-opened.
 *   GET    /v1/rooms/<room>              200 RelayRoomState, 404 when the relay does not have it
 *   POST   /v1/rooms/<room>/close        202 RelayRoomState with state `closing`. Ends the night:
 *                                            everyone is told `ended: closed` and disconnected,
 *                                            every track ends, the packet log is flushed, each
 *                                            track is made into its file, then `room-closed` is
 *                                            sent. The tracks are every manifest under
 *                                            `raw/<room>/tracks/`, whichever run wrote it, not
 *                                            what the relay remembers. So it also works for a
 *                                            room the relay does not have (it restarted): the
 *                                            room is finished from the bucket.
 *                                            Sent again for a finished room, `room-closed` is
 *                                            sent again from `recorded.json`.
 *   POST   /v1/rooms/<room>/files        202 RelayRoomState with state `closing`. Makes the room's
 *                                            files again from its packet log, as a close does, even
 *                                            when `recorded.json` exists, then writes it again and
 *                                            sends `room-closed` again (the same fact id: the API
 *                                            takes it as the same report). The files keep their keys;
 *                                            each is replaced whole. For a night whose files came out
 *                                            wrong, after a fix to the converter. 409 while the room
 *                                            is open. Sent while the files are being made (by a close
 *                                            or by this), it answers the room's state and starts
 *                                            nothing new. Added in protocol 1 (D46): a relay that does
 *                                            not know it answers 405.
 *   DELETE /v1/rooms/<room>/peers/<peer> 204, also when the peer is not there. Removes one peer:
 *                                            a feed from OBS (its `feedId` is then refused until
 *                                            the room closes) or a person (told `ended: removed`).
 *                                            `<peer>` is the peer id, percent-encoded.
 *
 * Other answers: 400 for a request that is not well formed (a room that is
 * not a UUID), 401 for a bad signature, 503 when the relay cannot do it
 * right now (storage or the recorder is down); the API treats 503 and no
 * answer as "the media server is unavailable", as it does for LiveKit.
 *
 * WHEN THE API OPENS A ROOM. The relay never opens one by itself, and
 * forgets them all when it restarts. So the API sends the `PUT` every time
 * it is about to hand out a way in: in `POST /api/live/join`, when the
 * companion trades a code in, when the companion asks for a feed's status
 * during a night, and for every night being recorded when `relay-started`
 * arrives. The room for a night in progress is always that night's session
 * id; a new id is only made when no night is being recorded.
 *
 * WHEN THE API LOOKS FOR ITSELF. When the API starts, and when
 * `relay-started` arrives, it asks for the room of every night being
 * recorded (`PUT`, whose answer is the room's state) and starts the
 * empty-room wait for any that has no peers. After a close it waits for
 * `room-closed` and sends the close again every
 * `RELAY_CLOSE_RESEND_SECONDS` until it comes.
 */
export const RELAY_COMMAND_PATHS = {
  health: "/v1/health",
  rooms: "/v1/rooms",
  room: (room: string): string => `/v1/rooms/${encodeURIComponent(room)}`,
  closeRoom: (room: string): string => `/v1/rooms/${encodeURIComponent(room)}/close`,
  remakeFiles: (room: string): string => `/v1/rooms/${encodeURIComponent(room)}/files`,
  peer: (room: string, peerId: string): string => `/v1/rooms/${encodeURIComponent(room)}/peers/${encodeURIComponent(peerId)}`,
} as const;

export const RelayHealth = Schema.Struct({
  version: Schema.Int,
  run: RelayRun,
  startedAtMs: UnixMs,
  /** How many rooms are open or closing. */
  rooms: Schema.Int,
  /** The live recorder process. `off` when the relay runs without one. */
  recorder: Schema.Literals(["running", "restarting", "off"]),
  /**
   * The relay's clock right now. A session's zero is on the relay's clock,
   * while the API places markers and matches with its own; this lets the API
   * measure the difference. Optional: older relays do not send it.
   */
  nowMs: Schema.optionalKey(UnixMs),
});
export type RelayHealth = typeof RelayHealth.Type;

/** One room as the relay has it: who is in it and every live track's facts. */
export const RelayRoomState = Schema.Struct({
  room: Id,
  run: RelayRun,
  /** `closing`: closed to everyone, its files being made. */
  state: Schema.Literals(["open", "closing"]),
  /** When this run opened the room. */
  openedAtMs: UnixMs,
  peers: Schema.Array(RelayPeer),
  /** The tracks being published now, with what `track-started` said of each. */
  tracks: Schema.Array(Schema.Struct({ track: RelayTrackFacts, storage: RelayTrackStorage })),
});
export type RelayRoomState = typeof RelayRoomState.Type;

export const RelayRoomList = Schema.Struct({ run: RelayRun, rooms: Schema.Array(RelayRoomState) });
export type RelayRoomList = typeof RelayRoomList.Type;

// ---- A local reader of a track (added for the live detector, D47) -------------------------

/**
 * One more command, signed like the others, for a program on the relay's
 * own machine that wants a copy of a live track (the game detector):
 *
 *   PUT    /v1/rooms/<room>/tracks/<track>/reader   200 RelayReader. Body RelayReaderRequest.
 *          The relay sends the track's RTP, as it arrives, to `127.0.0.1:<port>`
 *          and its RTCP to `<port> + 1`, until the track ends or the reader is
 *          removed. The same request again changes nothing; another port
 *          moves the copy there. One reader per track. 404 when the room or
 *          the track is not live, 400 for a port outside 1024 to 65534.
 *   DELETE /v1/rooms/<room>/tracks/<track>/reader   204, also when there is none.
 *
 * The copy carries no RTP header extensions and is never thinned for
 * bandwidth. For a picture, the relay asks the publisher for a keyframe
 * every `keyframeEveryMs` (default 1000), so a reader that decodes only
 * keyframes sees about one picture a second whatever the publisher's own
 * keyframe interval is. A reader that wants a track's sound asks for the
 * sound track separately (a feed's picture and sound are two tracks).
 *
 * Only loopback: the relay never sends a copy to another machine. A new
 * optional command: older relays answer 404, and nothing else changes, so
 * the protocol version stays 1.
 */
export const relayReaderPath = (room: string, track: string): string =>
  `/v1/rooms/${encodeURIComponent(room)}/tracks/${encodeURIComponent(track)}/reader`;

export const RelayReaderRequest = Schema.Struct({
  port: Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65534 })),
  keyframeEveryMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 250, maximum: 60_000 }))),
});
export type RelayReaderRequest = typeof RelayReaderRequest.Type;

/** What the reader will receive: enough to describe the RTP to a depayloader. */
export const RelayReader = Schema.Struct({
  trackId: Id,
  port: Schema.Int,
  kind: Schema.Literals(["video", "audio"]),
  /** As in SDP: `video/H264`, `audio/opus`. */
  mimeType: Schema.String,
  payloadType: Schema.Int,
  clockRate: Schema.Int,
  channels: Schema.optionalKey(Schema.Int),
  ssrc: Schema.optionalKey(Schema.Int),
});
export type RelayReader = typeof RelayReader.Type;
