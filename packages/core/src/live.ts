/**
 * The live room: what the room page and the server agree on.
 */
import * as Schema from "effect/Schema";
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

/** Whether the live room can be used right now, and the night in progress if there is one. */
export const LiveStatus = Schema.Struct({
  /** False while the media server is off. The room cannot be joined. */
  available: Schema.Boolean,
  /** The session being recorded, once someone has published something. */
  session: Schema.optionalKey(Schema.Struct({ id: Id, title: Title, startedAt: Timestamp })),
});
export type LiveStatus = typeof LiveStatus.Type;

/** What the room page needs to connect. */
export const LiveJoin = Schema.Struct({
  /** LiveKit's WebSocket address. */
  url: Schema.String,
  /** A token for this user in this room. */
  token: Schema.String,
  room: Schema.String,
});
export type LiveJoin = typeof LiveJoin.Type;
