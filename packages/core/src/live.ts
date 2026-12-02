/**
 * The live room: what the room page and the server agree on.
 */
import * as Schema from "effect/Schema";
import { FEED_IDENTITY_PREFIX, isFeedIdentity } from "./companion.ts";
import { Timestamp, Title, type TrackKind } from "./events/common.ts";
import { Id } from "./ids.ts";

/**
 * A capture card shows up in the browser as a camera. The room page marks a
 * camera that is really a game feed by naming its track `game:<label>`, e.g.
 * `game:Switch`. A screen share is always a game feed.
 */
export const GAME_TRACK_PREFIX = "game:";

/** The name the room page gives a game feed's track. */
export const gameTrackName = (label: string): string => `${GAME_TRACK_PREFIX}${label}`;

/**
 * What a published LiveKit track is, from its source and name.
 * `source` is LiveKit's: `camera`, `microphone`, `screen_share` or
 * `screen_share_audio` (any case). Returns undefined for a source that is
 * not recorded as a feed.
 */
export const feedKindOf = (track: { readonly source: string; readonly name?: string }): TrackKind | undefined => {
  const source = track.source.toLowerCase();
  if (source === "screen_share" || source === "screen_share_audio") return "game";
  if (source === "camera") return track.name?.startsWith(GAME_TRACK_PREFIX) ? "game" : "camera";
  if (source === "microphone") return "mic";
  return undefined;
};

/** The label for a feed: the game feed's own name, or its owner's name. */
export const feedLabelOf = (track: { readonly source: string; readonly name?: string }, ownerName: string): string => {
  if (track.name?.startsWith(GAME_TRACK_PREFIX)) return track.name.slice(GAME_TRACK_PREFIX.length) || "Game";
  const source = track.source.toLowerCase();
  if (source === "screen_share") return `${ownerName}'s screen`;
  if (source === "screen_share_audio") return `${ownerName}'s screen audio`;
  return ownerName;
};

/**
 * A feed from OBS carries its label in its identity.
 *
 * LiveKit takes a WHIP stream as it comes: whatever the Ingress was told,
 * the tracks arrive as a camera called `synthesized-camera` and a microphone
 * called `synthesized-microphone` (seen on a real server, D29). The
 * identity is the one thing the server chooses that reaches both the
 * webhooks and every browser, so the label travels in the feed key:
 * `<nonce>.<label in base64url>`. The nonce keeps two feeds with the same
 * label apart.
 */
export const obsFeedKey = (label: string, nonce: string): string => {
  const bytes = new TextEncoder().encode(label);
  const base64 = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
  return `${nonce}.${base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
};

/** The label inside a feed identity, or undefined when it is not one of ours or carries none. */
export const obsFeedLabel = (identity: string): string | undefined => {
  if (!isFeedIdentity(identity)) return undefined;
  const key = identity.slice(identity.lastIndexOf(":") + 1);
  const dot = key.indexOf(".");
  if (dot < 0 || identity.length <= FEED_IDENTITY_PREFIX.length) return undefined;
  try {
    const binary = atob(key.slice(dot + 1).replace(/-/g, "+").replace(/_/g, "/"));
    const label = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
    return label === "" ? undefined : label;
  } catch {
    return undefined;
  }
};

/** What a game feed is called when nothing better is known. */
export const DEFAULT_FEED_LABEL = "Game";

/** Whether a track is picture or sound: from its MIME type when there is one, else from its source. */
const mediaOf = (track: { readonly source: string; readonly mimeType?: string }): "video" | "audio" | undefined => {
  const mime = track.mimeType?.toLowerCase() ?? "";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  const source = track.source.toLowerCase();
  if (source === "camera" || source === "screen_share") return "video";
  if (source === "microphone" || source === "screen_share_audio") return "audio";
  return undefined;
};

/**
 * What a published track is and what to call it, given who published it.
 * Undefined for a track that is not recorded as a feed.
 *
 * For a person this is `feedKindOf` and `feedLabelOf`. For a feed from OBS
 * the track's source and name say nothing (see `obsFeedKey`), so only
 * picture or sound is read from the track: both are the game, the picture
 * under the feed's label and the sound under "<label> audio".
 */
export const feedOfTrack = (
  identity: string,
  track: { readonly source: string; readonly name?: string; readonly mimeType?: string },
  ownerName: string,
): { readonly kind: TrackKind; readonly label: string } | undefined => {
  if (!isFeedIdentity(identity)) {
    const kind = feedKindOf(track);
    return kind === undefined ? undefined : { kind, label: feedLabelOf(track, ownerName) };
  }
  const media = mediaOf(track);
  if (media === undefined) return undefined;
  // A label in the identity wins, as it always has (LiveKit, D29). On the
  // relay the identity carries none (`feed:<user id>:<feed id>`) and the
  // feed's tracks are named after the feed instead (`liveKitTrackOf` in
  // `relay.ts`), so the label is read from the name.
  const named = track.name?.startsWith(GAME_TRACK_PREFIX) ? track.name.slice(GAME_TRACK_PREFIX.length) : undefined;
  const label = obsFeedLabel(identity) ?? (named || DEFAULT_FEED_LABEL);
  return { kind: "game", label: media === "video" ? label : `${label} audio` };
};

/** Whether the live room can be used right now, and the night in progress if there is one. */
export const LiveStatus = Schema.Struct({
  /** False while the media server is off. The room cannot be joined. */
  available: Schema.Boolean,
  /** The session being recorded, once someone has published something. */
  session: Schema.optionalKey(Schema.Struct({ id: Id, title: Title, startedAt: Timestamp })),
});
export type LiveStatus = typeof LiveStatus.Type;

/**
 * What the room page needs to connect when LiveKit runs the room. `backend`
 * is absent in answers from before there was a choice, and absent means LiveKit.
 */
export const LiveKitJoin = Schema.Struct({
  backend: Schema.optionalKey(Schema.Literal("livekit")),
  /** LiveKit's WebSocket address. */
  url: Schema.String,
  /** A token for this user in this room. */
  token: Schema.String,
  room: Schema.String,
});
export type LiveKitJoin = typeof LiveKitJoin.Type;

/**
 * What the room page needs to connect when the relay runs the room
 * (`relay.ts`). The same three fields mean the same things, so the page's
 * `connect(url, token)` takes either.
 */
export const RelayJoin = Schema.Struct({
  backend: Schema.Literal("relay"),
  /** The relay protocol the API speaks (`RELAY_PROTOCOL_VERSION`). A page built for another reloads itself. */
  version: Schema.Int,
  /** The relay's signalling WebSocket, e.g. `wss://relay.example.com/v1/signal` (`relaySignalUrl`). */
  url: Schema.String,
  /** A page token (`RelayPageClaims`): good for opening the socket within `expiresInSeconds`. */
  token: Schema.String,
  /** The room, which is the session's id. */
  room: Schema.String,
  /** How long the token can be used for, in seconds from now. */
  expiresInSeconds: Schema.Finite,
});
export type RelayJoin = typeof RelayJoin.Type;

/** `POST /api/live/join`: the answer, for whichever backend runs the room (`liveBackendOf`). */
export const LiveJoin = Schema.Union([RelayJoin, LiveKitJoin]);
export type LiveJoin = typeof LiveJoin.Type;

/** Which backend a join answer is for. */
export const liveBackendOf = (join: LiveJoin): "livekit" | "relay" => join.backend ?? "livekit";
