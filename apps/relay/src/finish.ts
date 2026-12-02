// Finishing a closed room: every track that left a manifest in the bucket,
// whichever relay run wrote it, becomes its file, and the result is written
// to `recorded.json`, which is also the body of the `room-closed` callback.
// Everything here works from the bucket, so it gives the same answer when a
// different run of the relay does it, or when it is done twice.
import * as Schema from "effect/Schema";
import {
  type Id,
  RELAY_PROTOCOL_VERSION,
  RelayCallback,
  relayEventIds,
  relayKeys,
  type RelayRecordedTrack,
  RelayTrackManifest,
  type RelayUnrecordedTrack,
} from "@smash-clips/core";
import { type ConvertedTrack, convertRun, type FileSink } from "./convert.ts";
import type { Storage } from "./s3.ts";

export type RoomClosed = Extract<RelayCallback, { event: "room-closed" }>;

const decodeManifest = Schema.decodeUnknownOption(RelayTrackManifest);
const decodeCallback = Schema.decodeUnknownOption(RelayCallback);

/** The finished room's record, if it is in the bucket: the room was closed before and need not be converted again. */
export const readRecorded = async (storage: Pick<Storage, "getIfThere">, room: string): Promise<RoomClosed | undefined> => {
  const body = await storage.getIfThere(relayKeys.recorded(room));
  if (!body) return undefined;
  try {
    const decoded = decodeCallback(JSON.parse(body.toString("utf8")));
    if (decoded._tag === "Some" && decoded.value.event === "room-closed") return decoded.value;
  } catch {
    // Falls through: a record that cannot be read is made again.
  }
  return undefined;
};

/** Every track manifest of a room, by the run that wrote it, oldest run first. Manifests that cannot be read are reported and left out. */
export const readManifests = async (
  storage: Pick<Storage, "list" | "get">,
  room: string,
  note: (message: string) => void,
): Promise<Map<string, RelayTrackManifest[]>> => {
  const byRun = new Map<string, RelayTrackManifest[]>();
  for (const object of await storage.list(relayKeys.manifestPrefix(room))) {
    if (!object.key.endsWith(".json")) continue;
    let manifest: RelayTrackManifest | undefined;
    try {
      const decoded = decodeManifest(JSON.parse((await storage.get(object.key)).toString("utf8")));
      if (decoded._tag === "Some") manifest = decoded.value;
    } catch {
      manifest = undefined;
    }
    if (!manifest) {
      note(`manifest ${object.key} cannot be read and its track is left out`);
      continue;
    }
    byRun.set(manifest.track.run, [...(byRun.get(manifest.track.run) ?? []), manifest]);
  }
  return new Map([...byRun].sort(([a], [b]) => (a < b ? -1 : 1)));
};

/** The `room-closed` callback from what the conversions gave, tracks in the order they started. */
export const roomClosedOf = (room: Id, run: string, closedAtMs: number, converted: readonly ConvertedTrack[]): RoomClosed => {
  const inOrder = [...converted].sort((a, b) => a.manifest.track.startedAtMs - b.manifest.track.startedAtMs || (a.manifest.track.id < b.manifest.track.id ? -1 : 1));
  const recorded: RelayRecordedTrack[] = [];
  const unrecorded: RelayUnrecordedTrack[] = [];
  for (const { manifest, outcome } of inOrder) {
    if ("recorded" in outcome) recorded.push({ track: manifest.track, ...outcome.recorded });
    else unrecorded.push({ track: manifest.track, reason: outcome.unrecorded });
  }
  return { version: RELAY_PROTOCOL_VERSION, id: relayEventIds.roomClosed(room), run, event: "room-closed", room, closedAtMs, recorded, unrecorded };
};

/** Ends the unfinished uploads of a room's files. A failure here is reported and does not stop the close. */
export const abortLeftovers = async (
  storage: Pick<Storage, "abortUploads">,
  room: string,
  manifests: readonly RelayTrackManifest[],
  note: (message: string) => void,
): Promise<number> => {
  let aborted = 0;
  for (const manifest of manifests) {
    try {
      aborted += await storage.abortUploads(relayKeys.file(room, manifest.track.id));
    } catch (error) {
      note(`room ${room}: unfinished uploads of track ${manifest.track.id} could not be cleared: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (aborted > 0) note(`room ${room}: cleared ${aborted} unfinished upload${aborted === 1 ? "" : "s"} left by an earlier close`);
  return aborted;
};

/**
 * Makes a closed room's files and its record, and returns the callback to
 * send. If the record is already there the room was finished before: it is
 * returned as it is, with this run as the sender.
 */
export const finishRoom = async (deps: {
  storage: Storage;
  openSink: (manifest: RelayTrackManifest) => FileSink;
  run: string;
  now: () => number;
  note: (message: string) => void;
}, room: Id, closedAtMs: number, options: { readonly again?: boolean } = {}): Promise<RoomClosed> => {
  // `again`: the files are made anew from the packet log whatever the record says (`POST /v1/rooms/<room>/files`).
  const before = await readRecorded(deps.storage, room);
  if (before && !options.again) return { ...before, run: deps.run };
  const converted: ConvertedTrack[] = [];
  const byRun = await readManifests(deps.storage, room, deps.note);
  // A close that was cut off (the relay died while converting) left uploads in parts that will never be
  // completed. Only one close of a room runs at a time, so whatever is unfinished now is such a leftover.
  await abortLeftovers(deps.storage, room, [...byRun.values()].flat(), deps.note);
  for (const [run, manifests] of byRun) {
    const started = deps.now();
    const results = await convertRun(deps.storage, room, run, manifests, deps.openSink, deps.note);
    converted.push(...results);
    const made = results.filter((r) => "recorded" in r.outcome).length;
    deps.note(`room ${room}: run ${run}: ${made} of ${results.length} tracks made into files in ${((deps.now() - started) / 1000).toFixed(1)} s`);
    for (const { manifest, outcome } of results) {
      const c = outcome.counts;
      const counts = c ? ` (${c.packets} packets, ${c.reordered} out of order, ${c.missing} never arrived, ${c.tooLate} too late, ${c.duplicates} twice, ${c.reanchored} re-anchored, ${c.filled} lost sound frames filled)` : "";
      deps.note(`room ${room}: track ${manifest.track.id} ${manifest.track.source} "${manifest.track.label}": ${"recorded" in outcome ? `${outcome.recorded.bytes} bytes` : `no file: ${outcome.unrecorded}`}${counts}`);
    }
  }
  // Made again: the night ended when it ended the first time.
  const closed = roomClosedOf(room, deps.run, before?.closedAtMs ?? closedAtMs, converted);
  await deps.storage.put(relayKeys.recorded(room), JSON.stringify(closed));
  return closed;
};
