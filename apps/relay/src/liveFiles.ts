// Reading the live recorder's pieces back out of the bucket.
//
//   node src/liveFiles.ts all <room> <output directory>
//       every track, every part, as one MP4 each (pieces joined, nothing re-encoded)
//   node src/liveFiles.ts range <room> <from> <to> <output.mp4> <track id> [<track id> ...]
//       the pieces of those tracks that overlap [from, to] (Unix seconds on the
//       relay's clock), cut to the frame with ffmpeg (picture re-encoded, sound
//       copied) and muxed into one file. Works
//       while the tracks are still being recorded: it uses only what is in storage.
//
// A track's pieces are <prefix>/<part>/00000.m4s (the init piece) and 00001.m4s
// onwards (each the init piece followed by one fragment), and <prefix>/index.json
// lists them with the Unix time each starts at. The MP4 timestamps inside are
// Unix time too, so pieces from different tracks line up with no arithmetic.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import type { Piece } from "./liveRecorder.ts";
import { getObject, listObjects, s3ConfigFromEnv } from "./s3.ts";

/** A piece with the init boxes (ftyp, moov) taken off, so pieces can be joined after one init. */
export const withoutInit = (piece: Buffer): Buffer => {
  const kept: Buffer[] = [];
  let at = 0;
  while (at + 8 <= piece.length) {
    const size = piece.readUInt32BE(at);
    const type = piece.toString("latin1", at + 4, at + 8);
    if (size < 8 || at + size > piece.length) break;
    if (type !== "ftyp" && type !== "moov") kept.push(piece.subarray(at, at + size));
    at += size;
  }
  return Buffer.concat(kept);
};

/** The init boxes alone. */
export const initOf = (piece: Buffer): Buffer => {
  let at = 0;
  while (at + 8 <= piece.length) {
    const size = piece.readUInt32BE(at);
    const type = piece.toString("latin1", at + 4, at + 8);
    if (type !== "ftyp" && type !== "moov") break;
    at += size;
    if (type === "moov") break;
  }
  return piece.subarray(0, at);
};

/** The pieces of an index that overlap [from, to], in Unix seconds; a piece runs until the next one starts. */
export const piecesInRange = (pieces: Piece[], from: number, to: number): Piece[] =>
  pieces.filter((piece, i) => {
    if (piece.pts === null) return false;
    const starts = piece.pts / 1e9;
    const next = pieces[i + 1];
    const samePart = next && next.key.split("/").at(-2) === piece.key.split("/").at(-2);
    const ends = samePart && next.pts !== null ? next.pts / 1e9 : starts + piece.duration / 1e9;
    return ends > from && starts < to;
  });

const isMain = process.argv[1]?.endsWith("liveFiles.ts");
if (isMain) {
  const s3 = s3ConfigFromEnv();
  const [mode, room] = process.argv.slice(2);
  const indexOf = async (track: string): Promise<{ kind: string; pieces: Piece[] }> => JSON.parse((await getObject(s3, `live/${room}/${track}/index.json`)).toString());
  const join = async (pieces: Piece[]): Promise<Buffer> => {
    const bodies: Buffer[] = [];
    for (const piece of pieces) {
      const body = await getObject(s3, piece.key);
      bodies.push(bodies.length === 0 ? body : withoutInit(body));
    }
    return Buffer.concat(bodies);
  };

  if (mode === "all") {
    const out = process.argv[4]!;
    mkdirSync(out, { recursive: true });
    const tracks = new Set((await listObjects(s3, `live/${room}/`)).map((o) => o.key.split("/")[2]!));
    for (const track of tracks) {
      const index = await indexOf(track);
      const parts = new Map<string, Piece[]>();
      for (const piece of index.pieces) {
        const part = piece.key.split("/").at(-2)!;
        parts.set(part, [...(parts.get(part) ?? []), piece]);
      }
      for (const [part, pieces] of parts) {
        const file = `${out}/${index.kind}-${track.slice(0, 4)}-part${part}.mp4`;
        writeFileSync(file, await join(pieces));
        console.log(JSON.stringify({ file, track, kind: index.kind, part: Number(part), pieces: pieces.length, startsAtUnix: pieces[0]!.pts! / 1e9 }));
      }
    }
  } else if (mode === "range") {
    const [from, to, output, ...tracks] = process.argv.slice(4);
    const started = Date.now();
    const inputs: string[] = [];
    for (const track of tracks) {
      const index = await indexOf(track);
      const pieces = piecesInRange(index.pieces, Number(from), Number(to));
      if (pieces.length === 0) throw new Error(`track ${track} has nothing in that range`);
      const file = `${output}.${track.slice(0, 4)}.tmp.mp4`;
      writeFileSync(file, await join(pieces));
      console.log(`${index.kind} ${track.slice(0, 4)}: ${pieces.length} pieces, ${pieces[0]!.pts! / 1e9} to ${pieces.at(-1)!.pts! / 1e9}`);
      inputs.push(file);
    }
    // The pieces carry Unix time. Keep those timestamps while cutting, so the
    // tracks stay lined up, then shift the result to start at zero.
    execFileSync(
      "ffmpeg",
      [
        "-v", "error", "-y",
        ...inputs.flatMap((f) => ["-copyts", "-i", f]),
        ...inputs.flatMap((_, i) => ["-map", String(i)]),
        "-ss", String(from), "-to", String(to),
        // The picture is re-encoded, as the worker that makes a watchable version
        // will: a copy could only start on a keyframe, that is, on a piece boundary.
        "-c:v", "libx264", "-preset", "veryfast", "-c:a", "copy",
        "-output_ts_offset", String(-Number(from)), output!,
      ],
      { stdio: "inherit" },
    );
    console.log(`cut in ${Date.now() - started} ms`);
  } else {
    console.error("usage: node src/liveFiles.ts all <room> <dir> | range <room> <from> <to> <out.mp4> <track>...");
    process.exit(1);
  }
}
