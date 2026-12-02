/**
 * The decisions of "assemble this session again" (an admin's request,
 * `SessionReassembly` in `SessionAssemblyWorkflow.ts`), as plain functions.
 *
 * Assembling again works from the recordings as they are now. With LiveKit
 * that is the files the log points at. With the relay it is also the relay's
 * own record of them, `raw/<room>/recorded.json`: when the room's files have
 * been made again from its packet log (`RELAY_COMMAND_PATHS.remakeFiles`),
 * that record has their new first and last frames, while the log still has
 * the times of the first making.
 */
import { RelayCallback, relayKeys, type Id, type RelayRecordedTrack } from "@smash-clips/core";
import * as Schema from "effect/Schema";
import type { RecordedTrack } from "../services/ReadModels.ts";

/** The recorded tracks of `recorded.json`, or undefined when it is not the room's `room-closed` record. */
export const relayRecordOf = (text: string, room: Id): ReadonlyArray<RelayRecordedTrack> | undefined => {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const decoded = Schema.decodeUnknownOption(RelayCallback)(json);
  if (decoded._tag === "None" || decoded.value.event !== "room-closed" || decoded.value.room !== room) return undefined;
  return decoded.value.recorded;
};

/**
 * The session's recordings with the times of the relay's current record,
 * where it has the same track in the same file in the room's own folder.
 * Everything else is as the log has it. A track the record no longer has is
 * kept: measuring its file says whether it is still there.
 */
export const currentRecordings = (
  room: Id,
  recorded: ReadonlyArray<RecordedTrack>,
  relayRecord: ReadonlyArray<RelayRecordedTrack> | undefined,
): ReadonlyArray<RecordedTrack> => {
  if (relayRecord === undefined) return recorded;
  const byId = new Map(relayRecord.map((track) => [track.track.id as string, track]));
  return recorded.map((track) => {
    const now = byId.get(track.trackId);
    if (now === undefined || now.file !== track.file || !now.file.startsWith(relayKeys.filePrefix(room))) return track;
    return {
      ...track,
      startedAt: new Date(now.firstFrameAtMs).toISOString(),
      endedAt: new Date(Math.max(now.firstFrameAtMs, now.lastFrameAtMs)).toISOString(),
    };
  });
};

/** The idempotency key of one reassembly's record: the same request recorded twice is one fact. */
export const reassemblyIdempotencyKey = (sessionId: Id, request: Id): string => `session-reassembly:${sessionId}:${request}`;
