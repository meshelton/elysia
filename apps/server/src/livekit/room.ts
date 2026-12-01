/**
 * The plain rules of the live room: which ids a LiveKit track gets, which
 * room a night uses, what a new session is called, and where "now" falls on
 * a session's timeline. No services here, so each rule is tested directly.
 */
import { Id } from "@smash-clips/core";
import * as Schema from "effect/Schema";
import { createHash } from "node:crypto";
import type { SessionRecord } from "../services/ReadModels.ts";

/** A room's name is its session's id, so only a UUID can name a room of ours. */
export const sessionIdOfRoom = (room: string): Id | undefined => (Schema.is(Id)(room) ? room : undefined);

/**
 * The id of the feed, and of the recorded track, that one LiveKit track
 * becomes. It is derived from the room and LiveKit's track sid rather than
 * drawn at random, for two reasons: `track_published` and `egress_ended` are
 * separate webhooks that must agree on it (a recorded track takes its kind
 * and label from the feed with the same id), and a webhook delivered twice
 * must name the same feed both times.
 */
export const feedIdFor = (room: string, trackSid: string): Id => {
  const bytes = createHash("sha256").update(`livekit-track/${room}/${trackSid}`).digest().subarray(0, 16);
  // Shaped as a name-based UUID (version 5, RFC variant), as `playerIdFor` does.
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return Id.make(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`);
};

/**
 * The title a session gets when it starts, e.g. "Game night, 30 Nov 2026".
 * An admin can rename it later.
 *
 * The date is the one in `timeZone`, by default the server's own (its `TZ`
 * setting). That matters: an evening in New York is already the next day in
 * UTC, so a server left on UTC titles a night with tomorrow's date.
 */
export const sessionTitle = (startedAt: Date, timeZone?: string): string =>
  `Game night, ${startedAt.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    ...(timeZone === undefined ? {} : { timeZone }),
  })}`;

/** The MIME type of a raw recording, from its extension. Egress picks the container from the codec. */
export const mimeTypeOfFile = (file: string): string | undefined => {
  if (file.endsWith(".mp4")) return "video/mp4";
  if (file.endsWith(".webm")) return "video/webm";
  if (file.endsWith(".ogg")) return "audio/ogg";
  return undefined;
};

/**
 * Where a moment falls on a session's timeline: seconds since it started, to
 * the millisecond. Never negative, even if the clocks disagree slightly.
 */
export const secondsInto = (session: Pick<SessionRecord, "startedAt">, nowMs: number): number =>
  Math.max(0, Math.round(nowMs - Date.parse(session.startedAt)) / 1000);

/**
 * The room tonight's joiners should use, out of the rooms LiveKit has open,
 * or undefined when a new one must be made.
 *
 * `statusOf` answers for a room's session: its status, or undefined when no
 * session has that id. A room is usable when its session is still being
 * recorded, or when it has no session yet (a room made earlier tonight in
 * which nobody has published). A room whose session has ended is on its way
 * out: joining it would publish into a night that is already over.
 */
export const roomToJoin = (
  rooms: ReadonlyArray<{ readonly room: string; readonly status: SessionRecord["status"] | undefined }>,
): string | undefined =>
  // The room being recorded wins over an empty one, so nobody is sent to a
  // second room while a night is in progress.
  (rooms.find((room) => room.status === "recording") ?? rooms.find((room) => room.status === undefined))?.room;
