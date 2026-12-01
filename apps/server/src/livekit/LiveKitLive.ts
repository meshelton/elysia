/**
 * The `LiveKit` service on the real SDK.
 *
 * The media server only exists on game nights (docs/DECISIONS.md, D6). While
 * it is off there is no `host`, and everything that needs the server fails
 * with `LiveKitUnavailable`. Two things never need it, because they are only
 * signatures made and checked with the API key: room tokens and webhooks.
 */
import { EgressClient, IngressClient, IngressInput, RoomServiceClient, TwirpError } from "livekit-server-sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { LiveKit, LiveKitUnavailable, WebhookRejected, type LiveKitShape } from "../services/LiveKit.ts";
import { autoEgress } from "./recording.ts";
import { roomToken } from "./token.ts";
import { toLiveKitEvent, verifyWebhook } from "./webhooks.ts";

export interface LiveKitConfig {
  readonly apiKey: string;
  readonly apiSecret: string;
  /** LiveKit's API on the private network, e.g. `http://10.0.0.3:7880`. Absent while the media server is off. */
  readonly host?: string | undefined;
  /** The address browsers connect to, e.g. `wss://live.example.com`. */
  readonly publicUrl?: string | undefined;
  /** The bucket every track is recorded to. Without it no room can be made. */
  readonly recordings?:
    | {
        readonly bucket: string;
        /** S3 endpoint, e.g. `https://nyc3.digitaloceanspaces.com`. */
        readonly endpoint: string;
        readonly region: string;
        readonly accessKey: string;
        readonly secretKey: string;
      }
    | undefined;
  /** Seconds to wait for LiveKit to answer the `available` check. Defaults to 2. */
  readonly availableTimeoutSeconds?: number | undefined;
}

/** Seconds to wait for any other call. The server is one hop away on the private network. */
const REQUEST_TIMEOUT_SECONDS = 10;

/**
 * How long LiveKit keeps a room that nobody has joined yet, and one that
 * everybody has left, in seconds. The second is what ends a night nobody
 * ended by hand: the room closes, `room_finished` arrives and the session
 * ends. It is long enough for everyone to reload the page at once or take a
 * short break, and short enough that a forgotten night still gets assembled.
 */
export const EMPTY_ROOM_TIMEOUT_SECONDS = 10 * 60;
export const DEPARTURE_TIMEOUT_SECONDS = 5 * 60;

const reason = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export const makeLiveKit = (config: LiveKitConfig): LiveKitShape => {
  const keys = { apiKey: config.apiKey, apiSecret: config.apiSecret };
  const off = Effect.fail(new LiveKitUnavailable({ message: "the media server is off" }));

  // `failover: false`: the SDK's retry on other regions is for LiveKit Cloud.
  // Against our one server it would only double the wait.
  const clients = (timeoutSeconds: number) =>
    config.host === undefined
      ? undefined
      : {
          rooms: new RoomServiceClient(config.host, keys.apiKey, keys.apiSecret, {
            requestTimeout: timeoutSeconds,
            failover: false,
          }),
          egress: new EgressClient(config.host, keys.apiKey, keys.apiSecret, {
            requestTimeout: timeoutSeconds,
            failover: false,
          }),
          ingress: new IngressClient(config.host, keys.apiKey, keys.apiSecret, {
            requestTimeout: timeoutSeconds,
            failover: false,
          }),
        };
  const live = clients(REQUEST_TIMEOUT_SECONDS);
  const availableTimeoutSeconds = config.availableTimeoutSeconds ?? 2;
  const probe = clients(availableTimeoutSeconds);

  /** One call to the server. Whatever goes wrong, the caller learns only that the server did not help. */
  const calling = <A>(what: string, call: () => Promise<A>): Effect.Effect<A, LiveKitUnavailable> =>
    Effect.tryPromise({
      try: call,
      catch: (cause) => new LiveKitUnavailable({ message: `${what}: ${reason(cause)}` }),
    });

  /** LiveKit answers "not found" for something that is already gone, which is the outcome a delete wanted. */
  const isNotFound = (cause: unknown): boolean =>
    cause instanceof TwirpError && (cause.status === 404 || cause.code === "not_found");

  const deleteIngress = (ingressId: string): Effect.Effect<void, LiveKitUnavailable> =>
    live === undefined
      ? off
      : Effect.tryPromise({ try: () => live.ingress.deleteIngress(ingressId), catch: (cause) => cause }).pipe(
          Effect.asVoid,
          Effect.catchIf(isNotFound, () => Effect.void),
          Effect.mapError((cause) => new LiveKitUnavailable({ message: `deleting an ingress: ${reason(cause)}` })),
        );

  return {
    publicUrl: config.host === undefined ? undefined : config.publicUrl,

    available:
      probe === undefined
        ? Effect.succeed(false)
        : calling("checking the media server", () => probe.rooms.listRooms()).pipe(
            // The SDK's own timeout should fire first; this one holds even if
            // the connection hangs somewhere the SDK does not watch.
            Effect.timeoutOption(`${availableTimeoutSeconds + 1} seconds`),
            Effect.match({ onFailure: () => false, onSuccess: (answer) => answer._tag === "Some" }),
          ),

    listRooms:
      live === undefined
        ? off
        : calling("listing rooms", () => live.rooms.listRooms()).pipe(
            Effect.map((rooms) => rooms.map((room) => room.name)),
          ),

    createRoom: (room) => {
      if (live === undefined) return off;
      const recordings = config.recordings;
      // A room without auto egress would look fine and record nothing.
      // Refuse to make one rather than lose a night.
      if (recordings === undefined) {
        return Effect.fail(new LiveKitUnavailable({ message: "no recordings bucket is configured" }));
      }
      return calling("creating the room", () =>
        // Auto egress only takes effect when the room is created; creating a
        // room that exists returns it unchanged.
        live.rooms.createRoom({
          name: room,
          emptyTimeout: EMPTY_ROOM_TIMEOUT_SECONDS,
          departureTimeout: DEPARTURE_TIMEOUT_SECONDS,
          egress: autoEgress({
            bucket: recordings.bucket,
            endpoint: recordings.endpoint,
            region: recordings.region,
            accessKey: recordings.accessKey,
            secret: recordings.secretKey,
          }),
        }),
      ).pipe(Effect.asVoid);
    },

    deleteRoom: (room) =>
      live === undefined
        ? off
        : Effect.tryPromise({
            try: () => live.rooms.deleteRoom(room),
            catch: (cause) => cause,
          }).pipe(
            Effect.catchIf(isNotFound, () => Effect.void),
            Effect.mapError((cause) => new LiveKitUnavailable({ message: `deleting the room: ${reason(cause)}` })),
          ),

    activeRecordings: (room) =>
      live === undefined
        ? off
        : calling("listing recordings", () => live.egress.listEgress({ roomName: room, active: true })).pipe(
            Effect.map((egresses) => egresses.length),
          ),

    createFeedIngress: (input) =>
      live === undefined
        ? off
        : calling("creating an ingress", () =>
            live.ingress.createIngress(IngressInput.WHIP_INPUT, {
              name: input.label,
              roomName: input.room,
              participantIdentity: input.identity,
              participantName: input.name,
              // Passed on as sent: OBS already encodes H.264 and Opus, which
              // is what the recordings are. No track names or sources are
              // asked for, because LiveKit ignores them on this path
              // (docs/DECISIONS.md, D29); the identity says what the feed is.
              enableTranscoding: false,
            }),
          ).pipe(
            Effect.flatMap((info) =>
              // The address comes from LiveKit's own `ingress.whip_base_url`.
              info.url === "" || info.streamKey === ""
                ? Effect.fail(new LiveKitUnavailable({ message: "LiveKit has no WHIP address configured" }))
                : Effect.succeed({ ingressId: info.ingressId, whipUrl: info.url, streamKey: info.streamKey }),
            ),
          ),

    deleteIngress,

    deleteIngresses: (room) =>
      live === undefined
        ? off
        : calling("listing ingresses", () => live.ingress.listIngress({ roomName: room })).pipe(
            Effect.flatMap((ingresses) =>
              Effect.forEach(ingresses, (ingress) => deleteIngress(ingress.ingressId), { discard: true }),
            ),
          ),

    // Signing can only fail on a malformed key, which is a configuration
    // error, not something a caller can handle.
    tokenFor: (input) => Effect.promise(() => roomToken(keys, input)),

    readWebhook: (body, authorization) =>
      Effect.tryPromise({
        try: () => verifyWebhook(keys, body, authorization),
        catch: (cause) => new WebhookRejected({ message: reason(cause) }),
      }).pipe(Effect.map(toLiveKitEvent)),
  };
};

/** The `LiveKit` service for one configuration. Builds nothing and connects to nothing until it is used. */
export const LiveKitLive = (config: LiveKitConfig): Layer.Layer<LiveKit> => Layer.succeed(LiveKit, makeLiveKit(config));
