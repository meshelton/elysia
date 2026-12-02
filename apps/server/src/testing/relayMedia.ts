/**
 * Generated media shaped like the relay's, for tests: per-track files as
 * the converter is specified to make them (H.264 or Opus in fragmented MP4,
 * one track each), and a track's live pieces with their index and manifest
 * in the contract's storage layout. Everything is made by ffmpeg's built-in
 * sources, so no media files live in the repository.
 *
 * `relay.ts` says the container and the codecs and nothing about the
 * timestamps inside a per-track file, so both shapes can be made here:
 * starting at zero, or carrying Unix time as the live pieces do
 * (`unixSeconds`). ffmpeg will not write a fragmented MP4 that starts 56
 * years in, so those are made from zero and their fragments' decode times
 * moved afterwards, with the same box work the server uses to move them back.
 */
import { RELAY_LIVE_INDEX_PIECES, relayKeys, type RelayLiveIndex, type RelayLivePiece, type RelayTrackFacts, type RelayTrackManifest } from "@smash-clips/core";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { movedEarlier } from "../relay/livePieces.ts";

const exec = promisify(execFile);
const QUIET = ["-hide_banner", "-nostdin", "-y", "-loglevel", "error"];
/** A fragment per keyframe (video) or per second (sound), nothing in the `moov` but the track's description. */
const FRAGMENTED = ["-movflags", "+frag_keyframe+empty_moov+default_base_moof", "-frag_duration", "1000000"];

export type Rgb = readonly [number, number, number];
const hex = ([r, g, b]: Rgb) => `0x${[r, g, b].map((part) => part.toString(16).padStart(2, "0")).join("")}`;

/** The top-level boxes of an MP4, in order. */
export const boxesOf = (file: Uint8Array): Array<{ readonly type: string; readonly bytes: Uint8Array }> => {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const boxes: Array<{ type: string; bytes: Uint8Array }> = [];
  for (let at = 0; at + 8 <= file.length; ) {
    const size = view.getUint32(at);
    if (size < 8) break;
    boxes.push({ type: String.fromCharCode(...file.subarray(at + 4, at + 8)), bytes: file.subarray(at, at + size) });
    at += size;
  }
  return boxes;
};

/**
 * The file as a recorder that stamps wall-clock time would have written it:
 * every fragment `unixSeconds` later, and no index at the end (`mfra`),
 * which GStreamer's muxer does not write.
 */
const stamped = (path: string, unixSeconds: number | undefined): void => {
  const kept = Buffer.concat(boxesOf(readFileSync(path)).filter((box) => box.type !== "mfra").map((box) => box.bytes));
  writeFileSync(path, unixSeconds === undefined ? kept : movedEarlier(kept, -unixSeconds));
};

export interface RelayVideoSpec {
  readonly width: number;
  readonly height: number;
  /** One colour per second, so a frame's colour tells its time. A keyframe starts every second. */
  readonly colours: ReadonlyArray<Rgb>;
  readonly fps?: number;
  /** The Unix time, in whole seconds, of the first frame. Absent: the file starts at zero. */
  readonly unixSeconds?: number;
}

/** One track's picture as the relay's converter makes it: H.264 in fragmented MP4. */
export const makeRelayVideo = async (path: string, spec: RelayVideoSpec): Promise<void> => {
  const fps = spec.fps ?? 30;
  const parts = spec.colours.map((colour, i) => `color=c=${hex(colour)}:s=${spec.width}x${spec.height}:r=${fps}:d=1[v${i}]`);
  const joined = `${spec.colours.map((_, i) => `[v${i}]`).join("")}concat=n=${spec.colours.length}:v=1:a=0[v]`;
  mkdirSync(dirname(path), { recursive: true });
  await exec("ffmpeg", [
    ...QUIET,
    "-filter_complex", [...parts, joined].join(";"),
    "-map", "[v]",
    // Baseline and no B-frames, as WebRTC senders produce: decode order is display order.
    "-c:v", "libx264", "-preset", "ultrafast", "-profile:v", "baseline", "-pix_fmt", "yuv420p",
    "-g", String(fps), "-keyint_min", String(fps), "-sc_threshold", "0",
    ...FRAGMENTED,
    "-f", "mp4", path,
  ]);
  stamped(path, spec.unixSeconds);
};

/** One track's sound as the relay's converter makes it: Opus in fragmented MP4 (`audio/mp4`). */
export const makeRelayAudio = async (
  path: string,
  spec: { readonly hz: number; readonly seconds: number; readonly unixSeconds?: number },
): Promise<void> => {
  mkdirSync(dirname(path), { recursive: true });
  await exec("ffmpeg", [
    ...QUIET,
    "-f", "lavfi", "-i", `sine=frequency=${spec.hz}:sample_rate=48000:duration=${spec.seconds}`,
    "-c:a", "libopus", "-b:a", "64k", "-ac", "2",
    ...FRAGMENTED,
    "-f", "mp4", path,
  ]);
  stamped(path, spec.unixSeconds);
};

/**
 * Cuts a fragmented MP4 that starts at Unix time into live pieces, each the
 * init boxes followed by one fragment of about a second, and writes them as
 * one part of a track with what the index says of each.
 */
export const writeLivePart = (
  bucket: string,
  input: { readonly room: string; readonly trackId: string; readonly part: number; readonly file: string; readonly unixSeconds: number },
): Array<RelayLivePiece> => {
  const boxes = boxesOf(readFileSync(input.file));
  const init = Buffer.concat(boxes.filter((box) => box.type === "ftyp" || box.type === "moov").map((box) => box.bytes));
  const pieces: Array<RelayLivePiece> = [];
  const put = (key: string, body: Uint8Array) => {
    mkdirSync(dirname(join(bucket, key)), { recursive: true });
    writeFileSync(join(bucket, key), body);
  };
  const initKey = relayKeys.livePiece(input.room, input.trackId, input.part, 0);
  put(initKey, init);
  pieces.push({ key: initKey, init: true, pts: null, duration: 0, bytes: init.length });
  let n = 0;
  for (let i = 0; i < boxes.length; i++) {
    if (boxes[i]!.type !== "moof" || boxes[i + 1]?.type !== "mdat") continue;
    const body = Buffer.concat([init, boxes[i]!.bytes, boxes[i + 1]!.bytes]);
    const key = relayKeys.livePiece(input.room, input.trackId, input.part, n + 1);
    put(key, body);
    // The generated fragments are a second each, the first at the file's start.
    pieces.push({ key, init: false, pts: (input.unixSeconds + n) * 1e9, duration: 1e9, bytes: body.length });
    n++;
  }
  return pieces;
};

/** Writes a track's manifest and live index, as the relay keeps them while the night is on. */
export const writeLiveTrack = (
  bucket: string,
  track: RelayTrackFacts,
  pieces: ReadonlyArray<RelayLivePiece>,
  options: { readonly ended?: boolean; readonly piecesPerFile?: number } = {},
): void => {
  const manifest: RelayTrackManifest = {
    version: 1,
    track,
    logPort: 40000,
    logged: { payloadType: 100 },
    ended: options.ended ?? false,
    packets: 1,
    lostPackets: 0,
    latePackets: 0,
  };
  // The index as the relay keeps it: files of at most `piecesPerFile` pieces, each named after its first piece's time.
  const files: Array<readonly [string, RelayLiveIndex]> = [];
  const perFile = options.piecesPerFile ?? RELAY_LIVE_INDEX_PIECES;
  for (let at = 0; at < pieces.length; at += perFile) {
    const some = pieces.slice(at, at + perFile);
    const first = some.find((piece) => piece.pts !== null);
    if (first === undefined) continue;
    files.push([
      relayKeys.liveIndexFile(track.room, track.id, first.pts! / 1e6),
      { version: 1, track: track.id, kind: track.codec.mimeType.startsWith("video/") ? "video" : "audio", pieces: some },
    ]);
  }
  for (const [key, body] of [[relayKeys.manifest(track.room, track.id), manifest] as const, ...files]) {
    mkdirSync(dirname(join(bucket, key)), { recursive: true });
    writeFileSync(join(bucket, key), JSON.stringify(body));
  }
};
