import { newId, relayKeys, type Id, type RelayRecordedTrack } from "@smash-clips/core";
import { describe, expect, it } from "vitest";
import { currentRecordings, reassemblyIdempotencyKey, relayRecordOf } from "../src/assembly/reassemble.ts";
import type { RecordedTrack } from "../src/services/ReadModels.ts";

const room = newId();
const recordedTrack = (trackId: Id, file = relayKeys.file(room, trackId)): RecordedTrack => ({
  trackId,
  kind: "game",
  label: "Switch",
  ownerUserId: "u-mel",
  startedAt: "2026-12-02T20:00:00.040Z",
  endedAt: "2026-12-02T20:10:00.000Z",
  file,
  mimeType: "video/mp4",
});
const relayTrack = (trackId: Id, firstFrameAtMs: number, lastFrameAtMs: number, file = relayKeys.file(room, trackId)) =>
  ({ track: { id: trackId }, file, mimeType: "video/mp4", firstFrameAtMs, lastFrameAtMs, bytes: 1 }) as unknown as RelayRecordedTrack;

describe("assembling a session again", () => {
  it("takes each track's times from the relay's current record of its file", () => {
    const [a, b, c] = [newId(), newId(), newId()];
    const at = Date.parse("2026-12-02T20:00:00.540Z");
    const now = currentRecordings(room, [recordedTrack(a), recordedTrack(b), recordedTrack(c, "elsewhere/c.mp4")], [
      relayTrack(a, at, at + 600_000),
      // One frame: it begins and ends at the same moment.
      relayTrack(b, at, at - 5),
      relayTrack(c, at, at + 1, "elsewhere/c.mp4"),
    ]);
    expect(now[0]).toMatchObject({ startedAt: "2026-12-02T20:00:00.540Z", endedAt: "2026-12-02T20:10:00.540Z", label: "Switch" });
    expect(now[1]).toMatchObject({ startedAt: "2026-12-02T20:00:00.540Z", endedAt: "2026-12-02T20:00:00.540Z" });
    // A file outside the room's own folder is not the relay's to speak for.
    expect(now[2]).toEqual(recordedTrack(c, "elsewhere/c.mp4"));
  });

  it("keeps the log's times without a record, and for a track the record does not have", () => {
    const [a, b] = [newId(), newId()];
    expect(currentRecordings(room, [recordedTrack(a)], undefined)).toEqual([recordedTrack(a)]);
    expect(currentRecordings(room, [recordedTrack(a)], [relayTrack(b, 1, 2)])).toEqual([recordedTrack(a)]);
    // Nor when the record has the track in another file.
    expect(currentRecordings(room, [recordedTrack(a)], [relayTrack(a, 1, 2, relayKeys.file(room, b))])).toEqual([recordedTrack(a)]);
  });

  it("reads the relay's record only when it is this room's room-closed", () => {
    const record = { version: 1, id: "x", run: "1796000000000", event: "room-closed", room, closedAtMs: 1, recorded: [], unrecorded: [] };
    expect(relayRecordOf(JSON.stringify(record), room)).toEqual([]);
    expect(relayRecordOf(JSON.stringify(record), newId())).toBeUndefined();
    expect(relayRecordOf(JSON.stringify({ ...record, event: "room-emptied" }), room)).toBeUndefined();
    expect(relayRecordOf("{ not json", room)).toBeUndefined();
  });

  it("records each request once", () => {
    const [session, request] = [newId(), newId()];
    expect(reassemblyIdempotencyKey(session, request)).toBe(`session-reassembly:${session}:${request}`);
    expect(reassemblyIdempotencyKey(session, request)).not.toBe(reassemblyIdempotencyKey(session, newId()));
  });
});
