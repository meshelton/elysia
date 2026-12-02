/**
 * The live room's media server, whichever one runs it (docs/DECISIONS.md,
 * D43). The room's HTTP handlers (`http/live.ts`, `http/companion.ts`) keep
 * the rules: who may join, that the night's room is the session's id, the
 * server's clock for markers and matches, that only an admin stops a night.
 * This is the part that differs between LiveKit and the relay, and nothing
 * more: where tonight's room is, the answer that lets a person in, where OBS
 * sends a feed, and what "close the room" takes.
 *
 * Two implementations: `livekit/liveRoom.ts` over the `LiveKit` service
 * (what the handlers did themselves before there was a choice) and
 * `relay/liveRoom.ts` over the `Relay` service.
 */
import type { Id, LiveBackend, LiveJoin } from "@smash-clips/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { FeedClaims } from "../companion/codes.ts";
import type { LiveKitUnavailable } from "./LiveKit.ts";
import type { ReadModelError } from "./ReadModels.ts";
import type { RelayUnavailable } from "./Relay.ts";

/** The media server is off, or did not answer. The handlers answer 503. */
export type MediaServerUnavailable = LiveKitUnavailable | RelayUnavailable;

/** How the media server knows one feed from OBS: what goes into its feed token. */
export type FeedHandle = Pick<FeedClaims, "ingressId" | "feedId">;

export interface LiveRoomShape {
  readonly backend: LiveBackend;
  /** True when the media server answers. Never fails. */
  readonly available: Effect.Effect<boolean>;
  /**
   * Now, in Unix milliseconds, on the clock a night's media times are on:
   * what a marker or a match pressed this moment is placed with. LiveKit's
   * times are this server's own. The relay's are the relay's (a session's
   * zero is its first track's start there), so its answer is this server's
   * clock moved by the difference last measured against the relay's
   * (`relay/night.ts`, `clockOffsetFrom`). Never fails.
   */
  readonly mediaNow: Effect.Effect<number>;
  /** True when people can be let in right now: it answers, and there is an address to send them to. Never fails. */
  readonly joinable: Effect.Effect<boolean>;
  /**
   * The room for tonight, open on the media server: the one in use, or a new
   * one. Its name is the session's id, now or once someone publishes. Called
   * for one request at a time.
   */
  readonly roomForTonight: Effect.Effect<Id, MediaServerUnavailable | ReadModelError>;
  /** What the room page needs to connect this person to this room. */
  readonly join: (input: {
    readonly room: Id;
    readonly user: { readonly id: string; readonly name: string };
  }) => Effect.Effect<LiveJoin, MediaServerUnavailable>;
  /**
   * Somewhere for OBS to send one feed into this room, making sure the room
   * is there. Undefined when the room's night is over for good.
   */
  readonly makeFeed: (input: {
    readonly room: Id;
    readonly userId: string;
    readonly userName: string;
    readonly label: string;
    /** Random per link: keeps two feeds with the same label apart. */
    readonly nonce: string;
  }) => Effect.Effect<
    { readonly whipUrl: string; readonly streamKey: string; readonly handle: FeedHandle } | undefined,
    MediaServerUnavailable
  >;
  /** Take a feed off the air. One that is already gone is fine. */
  readonly stopFeed: (feed: FeedClaims & { readonly room: Id }) => Effect.Effect<void, MediaServerUnavailable>;
  /**
   * Whether a feed's night is still on, as far as the media server can say.
   * `recording` says the room's session is being recorded; without one the
   * media server is the only record of the night.
   */
  readonly nightIsOn: (room: Id, recording: boolean) => Effect.Effect<boolean, MediaServerUnavailable>;
  /**
   * Close a night's room after its session was ended: everyone is
   * disconnected and the recordings finish. `finishing` when the media
   * server will report the recordings; `gone` when it is not there to, so
   * nothing more will ever come from it. Never fails.
   */
  readonly endNight: (room: Id) => Effect.Effect<"finishing" | "gone">;
}

export class LiveRoom extends Context.Service<LiveRoom, LiveRoomShape>()("SmashClips.LiveRoom") {}
