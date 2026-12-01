/**
 * The media server's API: rooms, tokens, recordings in progress and
 * webhooks. LiveKit runs on the media server, which only exists while it is
 * needed (docs/DECISIONS.md, D6), so everything here can find it switched off.
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** The media server is off, or did not answer. */
export class LiveKitUnavailable extends Schema.TaggedError<LiveKitUnavailable>()("LiveKitUnavailable", {
  message: Schema.String,
}) {}

/** A webhook did not carry a valid signature for its body. Nothing in it can be trusted. */
export class WebhookRejected extends Schema.TaggedError<WebhookRejected>()("WebhookRejected", {
  message: Schema.String,
}) {}

/** What the server needs from one LiveKit webhook. Times are milliseconds since the epoch, on LiveKit's clock. */
export interface LiveKitEvent {
  /** LiveKit's id for this delivery's event: the idempotency key. */
  readonly id: string;
  readonly kind:
    | "room_started"
    | "room_finished"
    | "participant_joined"
    | "participant_left"
    | "track_published"
    | "track_unpublished"
    | "egress_started"
    | "egress_ended"
    | "other";
  readonly room: string;
  readonly createdAtMs: number;
  /**
   * Present for participant and track events. `identity` is the user's id,
   * or `feed:<user id>:<feed key>` for a feed from OBS (`ownerOfIdentity`).
   */
  readonly participant?: { readonly identity: string; readonly name: string };
  /** Present for track events. `sid` is LiveKit's track id, e.g. `TR_abc`. */
  readonly track?: { readonly sid: string; readonly source: string; readonly name: string; readonly mimeType: string };
  /** Present for `egress_ended`: the recording of one track. */
  readonly recording?: {
    readonly trackSid: string;
    /** False when the egress failed or recorded nothing; there is then no file. */
    readonly complete: boolean;
    readonly file?: string;
    readonly startedAtMs?: number;
    readonly endedAtMs?: number;
    readonly error?: string;
  };
}

/** Where OBS sends one feed: an ingress LiveKit made for it. */
export interface FeedIngress {
  /** LiveKit's id for the ingress, e.g. `IN_abc`. */
  readonly ingressId: string;
  /** The WHIP address, e.g. `https://live.example.com/w`. */
  readonly whipUrl: string;
  /** The bearer token OBS sends with its stream. */
  readonly streamKey: string;
}

export interface LiveKitShape {
  /** The address browsers connect to, e.g. `wss://live.example.com`. Undefined while the media server is off. */
  readonly publicUrl: string | undefined;
  /** True when the media server answers. Never fails. */
  readonly available: Effect.Effect<boolean>;
  /** The names of the rooms that exist right now. */
  readonly listRooms: Effect.Effect<ReadonlyArray<string>, LiveKitUnavailable>;
  /**
   * Make a room in which every published track is recorded to the bucket
   * under `raw/<room>/<participant>/<source>-<track id>-<time>.<ext>`.
   * Making a room that exists changes nothing.
   */
  readonly createRoom: (room: string) => Effect.Effect<void, LiveKitUnavailable>;
  /** Close a room: everyone is disconnected and every recording finishes. A missing room is fine. */
  readonly deleteRoom: (room: string) => Effect.Effect<void, LiveKitUnavailable>;
  /** How many recordings of this room have not finished yet. */
  readonly activeRecordings: (room: string) => Effect.Effect<number, LiveKitUnavailable>;
  /**
   * Make a WHIP ingress: an address a program like OBS streams to, whose
   * picture and sound are published in the room by a participant of their
   * own with this identity and name. The stream is passed on as it arrives,
   * not re-encoded, so it is recorded exactly as OBS sent it.
   */
  readonly createFeedIngress: (input: {
    room: string;
    identity: string;
    name: string;
    label: string;
  }) => Effect.Effect<FeedIngress, LiveKitUnavailable>;
  /** Delete an ingress. Whoever is streaming to it is cut off. A missing ingress is fine. */
  readonly deleteIngress: (ingressId: string) => Effect.Effect<void, LiveKitUnavailable>;
  /** Delete every ingress of a room, so nothing can stream into it again once the night is over. */
  readonly deleteIngresses: (room: string) => Effect.Effect<void, LiveKitUnavailable>;
  /** A token that lets this user join this room and publish. Works without the media server. */
  readonly tokenFor: (input: { identity: string; name: string; room: string }) => Effect.Effect<string>;
  /** Check a webhook's signature over its exact body and read it. Works without the media server. */
  readonly readWebhook: (
    body: string,
    authorization: string | undefined,
  ) => Effect.Effect<LiveKitEvent, WebhookRejected>;
}

export class LiveKit extends Context.Service<LiveKit, LiveKitShape>()("SmashClips.LiveKit") {}
