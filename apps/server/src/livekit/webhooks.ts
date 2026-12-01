/**
 * LiveKit webhooks: verify the signature, then record each event once.
 *
 * LiveKit signs a webhook with a JWT in the Authorization header that carries
 * a SHA-256 of the body, so a changed body or a wrong key fails verification.
 * It may deliver an event more than once; the event id is the idempotency key.
 */
import { WebhookReceiver, type WebhookEvent } from "livekit-server-sdk";
import type { LiveKitKeys } from "./token.ts";

export class WebhookRejected extends Error {
  readonly _tag = "WebhookRejected";
}

/** The verified event, or a rejection. Nothing from an unverified body is returned. */
export const verifyWebhook = async (
  keys: LiveKitKeys,
  body: string,
  authorization: string | undefined,
): Promise<WebhookEvent> => {
  if (!authorization) throw new WebhookRejected("missing Authorization header");
  try {
    return await new WebhookReceiver(keys.apiKey, keys.apiSecret).receive(body, authorization);
  } catch (cause) {
    throw new WebhookRejected(cause instanceof Error ? cause.message : "invalid signature");
  }
};

/** What the session pipeline needs from an event, as plain JSON. */
export interface WebhookSummary {
  id: string;
  event: string;
  /** Seconds since the epoch, on LiveKit's clock. */
  createdAt: number;
  room?: string;
  participant?: string;
  track?: { sid: string; source: string; type: string; mimeType: string };
  egress?: {
    egressId: string;
    status: string;
    /** The track this egress records, for a track egress. */
    trackId?: string;
    /** Nanoseconds since the epoch, on the server's clock. */
    startedAt: string;
    endedAt: string;
    files: Array<{ filename: string; location: string; startedAt: string; endedAt: string; size: string }>;
    error?: string;
  };
}

const text = (value: unknown): string => (value === undefined || value === null ? "" : String(value));

export const summarize = (event: WebhookEvent): WebhookSummary => {
  const json = event.toJson() as Record<string, any>;
  const egress = json.egressInfo as Record<string, any> | undefined;
  return {
    id: event.id,
    event: event.event,
    createdAt: Number(event.createdAt),
    room: json.room?.name ?? egress?.roomName,
    participant: json.participant?.identity,
    track: json.track && {
      sid: text(json.track.sid),
      source: text(json.track.source),
      type: text(json.track.type),
      mimeType: text(json.track.mimeType),
    },
    egress: egress && {
      egressId: text(egress.egressId),
      status: text(egress.status),
      trackId: egress.track?.trackId,
      startedAt: text(egress.startedAt),
      endedAt: text(egress.endedAt),
      files: ((egress.fileResults ?? []) as Array<Record<string, any>>).map((file) => ({
        filename: text(file.filename),
        location: text(file.location),
        startedAt: text(file.startedAt),
        endedAt: text(file.endedAt),
        size: text(file.size),
      })),
      error: egress.error || undefined,
    },
  };
};

/**
 * Events seen so far, keyed by event id.
 *
 * In memory only: enough for the phase 1 spike. From phase 2 the Session
 * entity holds the keys, so they survive a restart.
 */
export interface WebhookLog {
  /** Records the event unless its id was seen before. */
  record(summary: WebhookSummary): "recorded" | "duplicate";
  list(): WebhookSummary[];
}

export const makeWebhookLog = (): WebhookLog => {
  const seen = new Map<string, WebhookSummary>();
  return {
    record: (summary) => {
      if (seen.has(summary.id)) return "duplicate";
      seen.set(summary.id, summary);
      return "recorded";
    },
    list: () => [...seen.values()],
  };
};
