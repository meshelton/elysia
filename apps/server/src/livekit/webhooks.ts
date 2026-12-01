/**
 * LiveKit webhooks: verify the signature, then read the event into the small
 * shape the rest of the server works with (`LiveKitEvent`).
 *
 * LiveKit signs a webhook with a JWT in the Authorization header that carries
 * a SHA-256 of the body, so a changed body or a wrong key fails verification.
 * It may deliver an event more than once; the event's id is what makes
 * handling it twice harmless (see `sessionWebhooks.ts`).
 */
import { EgressStatus, TrackSource, WebhookReceiver, type WebhookEvent } from "livekit-server-sdk";
import type { LiveKitEvent } from "../services/LiveKit.ts";
import type { LiveKitKeys } from "./token.ts";

/**
 * The verified event. Rejects (with a plain `Error`) when the header is
 * missing or the signature does not match this exact body; nothing from an
 * unverified body is returned.
 */
export const verifyWebhook = async (
  keys: LiveKitKeys,
  body: string,
  authorization: string | undefined,
): Promise<WebhookEvent> => {
  if (!authorization) throw new Error("missing Authorization header");
  return new WebhookReceiver(keys.apiKey, keys.apiSecret).receive(body, authorization);
};

const KINDS: ReadonlySet<string> = new Set<LiveKitEvent["kind"]>([
  "room_started",
  "room_finished",
  "participant_joined",
  "participant_left",
  "track_published",
  "track_unpublished",
  "egress_started",
  "egress_ended",
]);

/** LiveKit's egress times are nanoseconds since the epoch; 0 means "not set". */
const nanosToMs = (nanos: bigint): number | undefined => (nanos > 0n ? Number(nanos / 1_000_000n) : undefined);

/**
 * The track sid inside a raw file's name, `<source>-<track sid>-<time>.<ext>`
 * (see `RAW_FILEPATH`). Only a fallback for an egress whose request does not
 * name its track.
 */
const trackSidInFile = (file: string): string | undefined => /-(TR_[A-Za-z0-9]+)-[^/]*$/.exec(file)?.[1];

const recordingOf = (event: WebhookEvent): LiveKitEvent["recording"] => {
  const egress = event.egressInfo;
  if (egress === undefined) return undefined;
  // Auto egress writes one file per track. An empty name means no file.
  const result = egress.fileResults.find((file) => file.filename !== "");
  const trackSid =
    (egress.request.case === "track" ? egress.request.value.trackId : "") ||
    (result === undefined ? undefined : trackSidInFile(result.filename));
  // Not the recording of one track (a composite, say): nothing we file.
  if (!trackSid) return undefined;
  // The file's own times when Egress reports them: the egress as a whole
  // starts a moment before its first recorded frame.
  const startedAtMs = nanosToMs(result?.startedAt ?? 0n) ?? nanosToMs(egress.startedAt);
  const endedAtMs = nanosToMs(result?.endedAt ?? 0n) ?? nanosToMs(egress.endedAt);
  return {
    trackSid,
    // A track that never sent media ends as EGRESS_ABORTED with no file
    // (docs/spikes/recording.md); a failure may leave a partial file we must
    // not treat as a recording.
    complete: egress.status === EgressStatus.EGRESS_COMPLETE && result !== undefined,
    ...(result === undefined ? {} : { file: result.filename }),
    ...(startedAtMs === undefined ? {} : { startedAtMs }),
    ...(endedAtMs === undefined ? {} : { endedAtMs }),
    ...(egress.error === "" ? {} : { error: egress.error }),
  };
};

/** What the server needs from a verified webhook. All times become milliseconds. */
export const toLiveKitEvent = (event: WebhookEvent): LiveKitEvent => {
  const kind = KINDS.has(event.event) ? (event.event as LiveKitEvent["kind"]) : "other";
  const recording = kind === "egress_ended" ? recordingOf(event) : undefined;
  return {
    id: event.id,
    kind,
    // Egress events carry no `room`; the egress names its room itself.
    room: event.room?.name || event.egressInfo?.roomName || "",
    // `createdAt` is in seconds.
    createdAtMs: Number(event.createdAt) * 1000,
    ...(event.participant === undefined
      ? {}
      : { participant: { identity: event.participant.identity, name: event.participant.name } }),
    ...(event.track === undefined
      ? {}
      : {
          track: {
            sid: event.track.sid,
            // The enum's name in lower case: `camera`, `microphone`,
            // `screen_share`, `screen_share_audio`, as in the raw file paths.
            source: (TrackSource[event.track.source] ?? "unknown").toLowerCase(),
            name: event.track.name,
            mimeType: event.track.mimeType,
          },
        }),
    ...(recording === undefined ? {} : { recording }),
  };
};
