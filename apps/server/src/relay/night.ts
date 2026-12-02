/**
 * The plain rules of a night on the relay: which room tonight uses, when a
 * closed room has been reported, what a look at the relay's rooms calls for,
 * and which folders a session's media is in. No services here, so each rule
 * is tested directly.
 */
import { relayKeys, type Id, type RelayRoomState } from "@smash-clips/core";
import { sessionIdOfRoom } from "../livekit/room.ts";
import type { SessionDetailRecord, SessionRecord } from "../services/ReadModels.ts";

/** A health answer that took longer than this says too little about the relay's clock to be used. */
export const CLOCK_SAMPLE_MAX_ROUND_TRIP_MS = 500;
/** How long a measured difference is used before it is measured again. */
export const CLOCK_OFFSET_FRESH_MS = 60_000;

/**
 * How far the relay's clock is ahead of this server's, in milliseconds, from
 * one health answer (`RelayHealth.nowMs`), or undefined when the answer
 * cannot say: an older relay sends no clock, and an answer that was long on
 * its way could have been read at any moment of that time. The relay is
 * taken to have read its clock half-way through the round trip, so the
 * measurement is off by at most half of it.
 *
 * Why it matters: a session's zero is its first track's start on the
 * relay's clock, and a marker or a match is "now, minus zero". With this
 * server's own "now", every marker of a night would sit wrong by the
 * difference between the two machines' clocks (D43, D45).
 */
export const clockOffsetFrom = (sample: {
  readonly sentAtMs: number;
  readonly answeredAtMs: number;
  readonly relayNowMs: number | undefined;
}): number | undefined => {
  const roundTrip = sample.answeredAtMs - sample.sentAtMs;
  if (sample.relayNowMs === undefined || roundTrip < 0 || roundTrip > CLOCK_SAMPLE_MAX_ROUND_TRIP_MS) return undefined;
  return Math.round(sample.relayNowMs - (sample.sentAtMs + sample.answeredAtMs) / 2);
};

/**
 * The room tonight's joiners should use, or undefined when a new id must be
 * drawn. The night being recorded always keeps its room, whether or not the
 * relay still has it (it forgets its rooms when it restarts, and the API
 * opens them again). Otherwise a room that is open with no session yet: one
 * made earlier tonight in which nobody has published.
 */
export const relayRoomToJoin = (facts: {
  /** The session being recorded, if there is one. */
  readonly recording: Id | undefined;
  /** The relay's rooms, each with its session's status (undefined: no session has that id). */
  readonly rooms: ReadonlyArray<{
    readonly room: string;
    readonly state: RelayRoomState["state"];
    readonly status: SessionRecord["status"] | undefined;
  }>;
}): Id | undefined => {
  if (facts.recording !== undefined) return facts.recording;
  for (const room of facts.rooms) {
    // A closing room is on its way out, and so is one whose session has ended.
    if (room.state !== "open" || room.status !== undefined) continue;
    const id = sessionIdOfRoom(room.room);
    if (id !== undefined) return id;
  }
  return undefined;
};

/**
 * Whether the relay's report of a closed room (`room-closed`) has arrived
 * and been acted on. The log has no event for the report itself, so this is
 * read from what the report leaves behind: `recorded.json` in the bucket
 * says the relay finished the room, and every file it made being a recorded
 * track of the session says the API heard.
 *
 * Until this is true the close is asked for again (the relay then sends the
 * report again), and assembly waits: on the relay this takes the place of
 * LiveKit's count of recordings still in progress.
 */
export const roomClosedReported = (facts: {
  /** `raw/<room>/recorded.json` exists. */
  readonly finished: boolean;
  /** The keys under `raw/<room>/files/`. */
  readonly files: ReadonlyArray<string>;
  readonly session: Pick<SessionDetailRecord, "status" | "recordedTracks"> | undefined;
}): boolean => {
  // Assembled: whatever was reported, nothing more can be added.
  if (facts.session?.status === "ready") return true;
  if (!facts.finished) return false;
  // A room that recorded nothing: there is nothing to hear about.
  if (facts.files.length === 0) return true;
  // Files, and no session or one still open: the report makes the session and ends it, so it has not been handled.
  if (facts.session === undefined || facts.session.status === "recording") return false;
  const recorded = new Set(facts.session.recordedTracks.map((track) => track.file));
  return facts.files.every((file) => recorded.has(file));
};

export type RoomAction =
  /** Nobody is in the room: start the wait after which it is closed. */
  | { readonly _tag: "WaitForEmptyRoom"; readonly room: Id }
  /** The room's night is over and the relay has not finished it: see the close through. */
  | { readonly _tag: "Close"; readonly room: Id };

/**
 * What one look at the relay calls for, when the API or the relay has just
 * started. `nights` are the sessions being recorded with the answer to
 * opening each one's room again; `rooms` are the other rooms the relay has,
 * with their sessions' statuses.
 */
export const afterLookingAtRelay = (facts: {
  readonly nights: ReadonlyArray<{ readonly room: Id; readonly state: RelayRoomState | "finished" }>;
  readonly rooms: ReadonlyArray<{ readonly state: RelayRoomState; readonly status: SessionRecord["status"] | undefined }>;
}): ReadonlyArray<RoomAction> => {
  const actions: Array<RoomAction> = [];
  const seen = new Set<string>();
  for (const night of facts.nights) {
    seen.add(night.room);
    // The relay will not open it again: it was closed while the API was not
    // listening. Asking for the close again brings the report.
    if (night.state === "finished" || night.state.state === "closing") actions.push({ _tag: "Close", room: night.room });
    else if (night.state.peers.length === 0) actions.push({ _tag: "WaitForEmptyRoom", room: night.room });
  }
  for (const { state, status } of facts.rooms) {
    const room = sessionIdOfRoom(state.room);
    if (room === undefined || seen.has(room)) continue;
    // A session that has ended, and its room is still there: the close was lost.
    if (status === "assembling" || state.state === "closing") actions.push({ _tag: "Close", room });
    // A room nobody has published in, with nobody in it.
    else if (status === undefined && state.peers.length === 0) actions.push({ _tag: "WaitForEmptyRoom", room });
  }
  return actions;
};

/**
 * The folders that hold a session's media besides `sessions/<id>/`: on the
 * relay, the room's raw folder (packet log, manifests, per-track files,
 * `recorded.json`) and its live pieces. A session recorded by LiveKit keeps
 * its raw files where they are, as it always has.
 */
export const relayMediaPrefixes = (
  sessionId: string,
  facts: {
    /** The relay runs the room now. */
    readonly relayIsBackend: boolean;
    /** The session is assembled, so `files` says everything about where its media is. */
    readonly assembled: boolean;
    /** The raw files of the session's tracks, recorded or assembled. */
    readonly files: ReadonlyArray<string>;
  },
): ReadonlyArray<string> => {
  const prefix = relayKeys.filePrefix(sessionId);
  // A night that is not assembled yet may have nothing on the log to tell by:
  // then the backend in use is the one that recorded it.
  const relays = facts.files.some((file) => file.startsWith(prefix)) || (facts.relayIsBackend && !facts.assembled);
  return relays ? relayKeys.roomPrefixes(sessionId) : [];
};
