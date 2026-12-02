// Plain functions about one track: whether a token allows it, what the relay
// knows of it (the facts that travel in callbacks and manifests), and the
// manifest the converter later reads from the bucket.
import {
  describeRelayTrack,
  isRelaySourceAllowed,
  mediaOfSource,
  type RelayCodec,
  type RelayErrorCode,
  type RelayOrigin,
  type RelayPageClaims,
  type RelaySource,
  type RelayTrack,
  type RelayTrackFacts,
  type RelayTrackManifest,
} from "@smash-clips/core";

export type Refusal = { readonly code: RelayErrorCode; readonly message: string };

/** Why a page may not publish this, or undefined when it may. */
export const produceRefusal = (
  claims: Pick<RelayPageClaims, "publish">,
  request: { readonly kind: "audio" | "video"; readonly source: RelaySource; readonly origin: RelayOrigin },
): Refusal | undefined => {
  if (request.origin === "obs") return { code: "invalid", message: "only OBS publishes with origin obs, over WHIP" };
  if (!isRelaySourceAllowed(request.source, request.origin)) return { code: "invalid", message: `${request.source} cannot come from ${request.origin}` };
  if (mediaOfSource(request.source) !== request.kind) return { code: "invalid", message: `${request.source} is ${mediaOfSource(request.source)}, not ${request.kind}` };
  if (!claims.publish.includes(request.source)) return { code: "forbidden", message: `this token does not allow publishing ${request.source}` };
  return undefined;
};

/** Why a page may not receive tracks, or undefined when it may. */
export const consumeRefusal = (claims: Pick<RelayPageClaims, "watch">): Refusal | undefined =>
  claims.watch ? undefined : { code: "forbidden", message: "this token does not allow watching" };

/** The part of mediasoup's RTP parameters these functions read. */
export type RtpParametersLike = {
  readonly codecs: ReadonlyArray<{ readonly mimeType: string; readonly clockRate: number; readonly channels?: number | undefined; readonly parameters?: Record<string, unknown> | undefined }>;
  readonly encodings?: ReadonlyArray<unknown> | undefined;
};

/** What was agreed for a track's media: the first codec that is not a retransmission stream. */
export const codecOf = (rtpParameters: RtpParametersLike): RelayCodec => {
  const codec = rtpParameters.codecs.find((c) => !/\/rtx$/i.test(c.mimeType)) ?? rtpParameters.codecs[0];
  if (!codec) return { mimeType: "application/octet-stream", clockRate: 90000 };
  const [kind = "", name = ""] = codec.mimeType.split("/");
  // The contract writes them `video/H264` and `audio/opus`, whatever case the publisher used.
  const mimeType = `${kind.toLowerCase()}/${/^h264$/i.test(name) ? "H264" : name.toLowerCase()}`;
  const profile = codec.parameters?.["profile-level-id"];
  return {
    mimeType,
    clockRate: codec.clockRate,
    ...(codec.channels !== undefined ? { channels: codec.channels } : {}),
    ...(typeof profile === "string" && profile !== "" ? { profileLevelId: profile.toLowerCase() } : {}),
  };
};

export type TrackOwner = { readonly peerId: string; readonly userId: string; readonly name: string };

/** A new track as the room sees it and as callbacks and manifests describe it. */
export const describeTrack = (input: {
  readonly id: RelayTrackFacts["id"];
  readonly room: RelayTrackFacts["room"];
  readonly owner: TrackOwner;
  readonly source: RelaySource;
  readonly origin: RelayOrigin;
  /** What the person typed (a capture card) or the WHIP token's label. */
  readonly label?: string | undefined;
  readonly rtpParameters: RtpParametersLike;
  readonly startedAtMs: number;
  readonly run: string;
}): { readonly track: RelayTrack; readonly facts: RelayTrackFacts } => {
  const { feed, label } = describeRelayTrack({ source: input.source, origin: input.origin, ownerName: input.owner.name, label: input.label });
  const track: RelayTrack = {
    id: input.id,
    peerId: input.owner.peerId,
    source: input.source,
    origin: input.origin,
    ...(feed !== undefined ? { feed } : {}),
    label,
    paused: false,
  };
  const facts: RelayTrackFacts = {
    id: input.id,
    room: input.room,
    peerId: input.owner.peerId,
    ownerUserId: input.owner.userId,
    ownerName: input.owner.name,
    source: input.source,
    origin: input.origin,
    ...(feed !== undefined ? { feed } : {}),
    label,
    startedAtMs: input.startedAtMs,
    codec: codecOf(input.rtpParameters),
    simulcastLayers: Math.max(1, input.rtpParameters.encodings?.length ?? 1),
    run: input.run,
  };
  return { track, facts };
};

export const MANIFEST_VERSION = 1;

/** What the packet log's tap has counted for a track so far. */
export type TrackCounters = {
  startedAtMicros: number | undefined;
  endedAtMicros: number | undefined;
  packets: number;
  lostPackets: number;
  latePackets: number;
};

export const trackManifest = (input: {
  readonly facts: RelayTrackFacts;
  readonly logPort: number;
  readonly logged: { readonly payloadType: number; readonly ssrc?: number | undefined };
  readonly counters: TrackCounters;
  readonly ended: boolean;
}): RelayTrackManifest => ({
  version: MANIFEST_VERSION,
  track: input.facts,
  logPort: input.logPort,
  logged: { payloadType: input.logged.payloadType, ...(input.logged.ssrc !== undefined ? { ssrc: input.logged.ssrc } : {}) },
  ...(input.counters.startedAtMicros !== undefined ? { startedAtMicros: input.counters.startedAtMicros } : {}),
  ...(input.counters.endedAtMicros !== undefined ? { endedAtMicros: input.counters.endedAtMicros } : {}),
  ended: input.ended,
  packets: input.counters.packets,
  lostPackets: input.counters.lostPackets,
  latePackets: input.counters.latePackets,
});

/**
 * The owner and feed id inside a feed's peer id (`feed:<user id>:<feed id>`),
 * or undefined for a person's. The feed id is a UUID and has no colon; a user
 * id may have.
 */
export const feedOfPeerId = (peerId: string): { readonly userId: string; readonly feedId: string } | undefined => {
  if (!peerId.startsWith("feed:")) return undefined;
  const rest = peerId.slice(5);
  const colon = rest.lastIndexOf(":");
  if (colon <= 0 || colon === rest.length - 1) return undefined;
  return { userId: rest.slice(0, colon), feedId: rest.slice(colon + 1) };
};
