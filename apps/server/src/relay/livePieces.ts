/**
 * Reading a stretch of a night out of the relay's live pieces, while the
 * night is still going (`packages/core/src/relay.ts`, "Storage layout"; the
 * spike's `apps/relay/src/liveFiles.ts` is where this was first done).
 *
 * A track's live recording is short fragmented-MP4 pieces,
 * `live/<room>/<track>/<part>/00001.m4s` onwards, each the part's init
 * boxes followed by one fragment, and an index beside them
 * (`live/<room>/<track>/index/<ms>.json`, files of five minutes) listing each
 * piece with the Unix time it starts at. The timestamps inside are Unix time
 * too, so pieces of different tracks line up without arithmetic.
 *
 * Three things are here, all plain:
 *
 * - `liveSourceFor`: do the pieces cover a time range yet, and which tracks
 *   are worth cutting;
 * - the box work: joining a part's pieces into one file and moving its
 *   timestamps to near zero (ffmpeg mis-cuts files whose timestamps are the
 *   size of Unix time when it is asked to keep them, D38);
 * - `liveRangeArgs`: the ffmpeg command that cuts the range, to the frame,
 *   with picture and sound kept together.
 *
 * `cutLiveRange` at the bottom is the thin part that fetches, runs and
 * uploads.
 */
import {
  livePiecesInRange,
  mediaOfSource,
  type RelayLiveIndex,
  type RelayLivePiece,
  type RelayMedia,
  type RelayTrackFacts,
} from "@smash-clips/core";

// ---------------------------------------------------------------------------
// Which tracks, and are their pieces there yet
// ---------------------------------------------------------------------------

/**
 * How long after its last piece a track is taken to have stopped. The
 * recorder writes a piece about every two seconds and rewrites the index as
 * often, so a track whose index has stood still this long is not coming back
 * with more of the range.
 */
export const LIVE_PIECES_SETTLE_MS = 30_000;

export interface LiveTrack {
  readonly trackId: string;
  readonly media: RelayMedia;
}

export type LiveSource =
  /** The range can be cut now, from these tracks: one game picture, and every sound. */
  | { readonly _tag: "Ready"; readonly tracks: ReadonlyArray<LiveTrack> }
  /** Pieces that reach the range's end are still on their way. */
  | { readonly _tag: "NotYet" }
  /** Everything has settled and no game picture has any piece in the range: there is nothing to cut. */
  | { readonly _tag: "Nothing" };

const endOfPieceMs = (piece: RelayLivePiece): number => ((piece.pts ?? 0) + piece.duration) / 1e6;

/**
 * Whether a range of the night can be cut from the live pieces yet.
 *
 * What goes into the cut is what a match is: the game's picture (the first
 * game feed that has any of the range) and every sound (game sound and
 * microphones). Cameras are left to the assembled session.
 *
 * A track has said all it will about the range when its pieces reach the
 * range's end, or when it has stood still for `LIVE_PIECES_SETTLE_MS` (it
 * stopped, or never recorded anything). Until every track has, the answer is
 * `NotYet`: cutting sooner would cut a match short.
 */
export const liveSourceFor = (facts: {
  /** Every track of the room, from its manifests. */
  readonly tracks: ReadonlyArray<Pick<RelayTrackFacts, "id" | "source" | "startedAtMs">>;
  /** Each track's live index, where it has one. */
  readonly indexes: ReadonlyMap<string, Pick<RelayLiveIndex, "pieces">>;
  readonly fromMs: number;
  readonly toMs: number;
  /** Now, on the same clock as the pieces (the relay's; the API's is within a moment of it). */
  readonly nowMs: number;
  readonly settleMs?: number;
}): LiveSource => {
  const settleMs = facts.settleMs ?? LIVE_PIECES_SETTLE_MS;
  const wanted = facts.tracks
    .filter((track) => track.source !== "camera" && track.startedAtMs < facts.toMs)
    .sort((a, b) => a.startedAtMs - b.startedAtMs);
  const usable: Array<LiveTrack> = [];
  for (const track of wanted) {
    const pieces = (facts.indexes.get(track.id)?.pieces ?? []).filter((piece) => piece.pts !== null);
    const last = pieces.at(-1);
    // The latest moment this track is known to have said something.
    const heardUntilMs = last === undefined ? track.startedAtMs : endOfPieceMs(last);
    const settled = heardUntilMs >= facts.toMs || facts.nowMs - Math.max(heardUntilMs, facts.toMs) >= settleMs;
    if (!settled) return { _tag: "NotYet" };
    if (livePiecesInRange(pieces, facts.fromMs, facts.toMs).length > 0) {
      usable.push({ trackId: track.id, media: mediaOfSource(track.source) });
    }
  }
  const picture = usable.find((track) => track.media === "video");
  if (picture === undefined) return { _tag: "Nothing" };
  return { _tag: "Ready", tracks: [picture, ...usable.filter((track) => track.media === "audio")] };
};

/** The part a piece belongs to, from its key (`live/<room>/<track>/<part>/<piece>.m4s`). */
export const partOfPiece = (key: string): string => key.split("/").at(-2) ?? "";

/** A range's pieces, grouped by part and in order: each group can be joined into one file. */
export const piecesByPart = (
  pieces: ReadonlyArray<RelayLivePiece>,
  fromMs: number,
  toMs: number,
): ReadonlyArray<ReadonlyArray<RelayLivePiece>> => {
  const parts = new Map<string, Array<RelayLivePiece>>();
  for (const piece of livePiecesInRange(pieces, fromMs, toMs)) {
    const part = partOfPiece(piece.key);
    parts.set(part, [...(parts.get(part) ?? []), piece]);
  }
  return [...parts.values()];
};

// ---------------------------------------------------------------------------
// The boxes of a fragmented MP4
// ---------------------------------------------------------------------------

/** Walks the boxes between two offsets, calling `visit` with each one's type and extent. */
const eachBox = (file: Uint8Array, from: number, to: number, visit: (type: string, start: number, end: number) => void): void => {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let at = from;
  while (at + 8 <= to) {
    const size = view.getUint32(at);
    // Sizes 0 ("to the end") and 1 (64-bit) are not what the recorder writes; stop rather than guess.
    if (size < 8 || at + size > to) return;
    visit(String.fromCharCode(file[at + 4]!, file[at + 5]!, file[at + 6]!, file[at + 7]!), at, at + size);
    at += size;
  }
};

/** A piece with its init boxes (`ftyp`, `moov`) taken off, so it can follow another piece of the same part. */
export const withoutInit = (piece: Uint8Array): Uint8Array => {
  const kept: Array<Uint8Array> = [];
  eachBox(piece, 0, piece.length, (type, start, end) => {
    if (type !== "ftyp" && type !== "moov") kept.push(piece.subarray(start, end));
  });
  return Buffer.concat(kept);
};

/** One part's pieces as one file: the first whole, the rest without their init boxes. */
export const joinPieces = (pieces: ReadonlyArray<Uint8Array>): Uint8Array =>
  Buffer.concat(pieces.map((piece, index) => (index === 0 ? piece : withoutInit(piece))));

const CONTAINERS: ReadonlySet<string> = new Set(["moov", "trak", "mdia", "moof", "traf"]);

/**
 * The same file with every fragment's decode time (`tfdt`) moved `seconds`
 * earlier. A whole number of seconds, so the move is exact in any timescale.
 * Both forms of `tfdt` are handled (the recorder writes the 64-bit one).
 * A file of one track, as the pieces are: the timescale is the first `mdhd`'s.
 */
export const movedEarlier = (file: Uint8Array, seconds: number): Uint8Array => {
  if (!Number.isInteger(seconds)) throw new Error("timestamps are moved by a whole number of seconds");
  const out = Buffer.from(file);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let timescale = 0;
  const walk = (from: number, to: number): void =>
    eachBox(out, from, to, (type, start, end) => {
      if (CONTAINERS.has(type)) walk(start + 8, end);
      // mdhd: version and flags, two times (4 or 8 bytes each), then the timescale.
      if (type === "mdhd" && timescale === 0) timescale = view.getUint32(start + (out[start + 8] === 1 ? 28 : 20));
      if (type === "tfdt") {
        const by = BigInt(seconds) * BigInt(timescale);
        if (out[start + 8] === 1) view.setBigUint64(start + 12, view.getBigUint64(start + 12) - by);
        else view.setUint32(start + 12, Number(BigInt(view.getUint32(start + 12)) - by));
      }
    });
  walk(0, out.length);
  return out;
};

/**
 * The whole number of seconds a range's files are moved back by, so that the
 * range starts a minute into them: near zero, and never negative for a piece
 * that begins a little before the range.
 */
export const baseSecondsFor = (fromMs: number): number => Math.floor(fromMs / 1000) - 60;

// ---------------------------------------------------------------------------
// The cut
// ---------------------------------------------------------------------------

/** The frame of a cut. A match's picture is scaled into it, with bars if its shape differs. */
export const LIVE_CUT_FRAME = { width: 1280, height: 720, fps: 30 } as const;

export interface LiveCutInput {
  /** A joined, moved file of one part of one track. */
  readonly path: string;
  readonly media: RelayMedia;
}

/**
 * The ffmpeg arguments (without the program name) that cut `[start, end]`
 * out of the inputs, in seconds of the inputs' own (moved) time.
 *
 * Picture and sound are both decoded, trimmed to the range and encoded
 * again: copying the sound through `-ss`/`-to` put it far from the picture
 * in the spike, and a copied picture could only start on a keyframe. The
 * inputs keep their timestamps (`-copyts`), which is what lines up tracks
 * and parts that start at different moments; each is then moved to start at
 * the range's zero.
 *
 * - Picture: the parts are laid over a black frame at their own times, so a
 *   gap between two parts (the recorder restarted) is black, not a jump.
 * - Sound: each part is padded with silence up to its own start
 *   (`aresample=async=1:first_pts=0`), then all are mixed at their recorded
 *   volume over a bed of silence, so there is always one sound track of the
 *   range's length.
 */
export const liveRangeArgs = (request: {
  readonly inputs: ReadonlyArray<LiveCutInput>;
  readonly start: number;
  readonly end: number;
  readonly output: string;
}): Array<string> => {
  const duration = request.end - request.start;
  if (!(duration > 0)) throw new Error("a cut needs a range with some length");
  if (!request.inputs.some((input) => input.media === "video")) throw new Error("a cut needs a picture");
  const { width, height, fps } = LIVE_CUT_FRAME;
  const t = (n: number): string => n.toFixed(3);
  const filters: Array<string> = [`color=c=black:s=${width}x${height}:r=${fps}:d=${t(duration)}[v0]`];
  const sounds: Array<string> = [];
  let pictures = 0;
  request.inputs.forEach((input, index) => {
    if (input.media === "video") {
      const fit = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
      filters.push(`[${index}:v:0]trim=start=${t(request.start)}:end=${t(request.end)},setpts=PTS-${t(request.start)}/TB,${fit}[p${index}]`);
      filters.push(`[v${pictures}][p${index}]overlay=0:0:eof_action=pass[v${pictures + 1}]`);
      pictures++;
    } else {
      filters.push(
        `[${index}:a:0]atrim=start=${t(request.start)}:end=${t(request.end)},asetpts=PTS-${t(request.start)}/TB,aresample=48000:async=1:first_pts=0,aformat=channel_layouts=stereo[s${index}]`,
      );
      sounds.push(`[s${index}]`);
    }
  });
  const silence = request.inputs.length;
  filters.push(`[${silence}:a:0]atrim=end=${t(duration)}[quiet]`);
  filters.push(`${sounds.join("")}[quiet]amix=inputs=${sounds.length + 1}:normalize=0:duration=longest[a]`);
  return [
    "-hide_banner", "-nostdin", "-y", "-nostats", "-v", "error",
    // Without -copyts ffmpeg starts every input at zero and the tracks no longer line up.
    "-copyts",
    ...request.inputs.flatMap((input) => ["-i", input.path]),
    "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
    "-filter_complex", filters.join(";"),
    "-map", `[v${pictures}]`, "-map", "[a]",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
    "-g", String(fps), "-keyint_min", String(fps), "-sc_threshold", "0",
    "-c:a", "aac", "-b:a", "160k", "-ac", "2",
    "-t", t(duration),
    "-movflags", "+faststart",
    request.output,
  ];
};
