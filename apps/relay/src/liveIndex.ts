// The bookkeeping of one track's live pieces: which objects a recorder file
// becomes, and the index files that list them (`RelayLiveIndex`). Plain data; the
// uploading is in liveRecorder.ts.
//
// The recorder's files of a part are 00000.m4s, 00001.m4s, ... and each is the
// init boxes followed by one fragment. In the bucket a part is
//   <part>/00000.m4s   the init boxes alone (taken from the first file)
//   <part>/00001.m4s   the recorder's file 0, whole
//   <part>/00002.m4s   the recorder's file 1, ...
// so object n + 1 is file n, and every object from 1 on plays by itself.
import { type Id, RELAY_LIVE_INDEX_PIECES, type RelayLiveIndex, type RelayLivePiece, relayKeys } from "@smash-clips/core";

export const LIVE_INDEX_VERSION = 1;

/** The init boxes (ftyp and moov) at the start of a fragmented MP4 file. */
export const initOf = (file: Buffer): Buffer => {
  let at = 0;
  while (at + 8 <= file.length) {
    const size = file.readUInt32BE(at);
    const type = file.toString("latin1", at + 4, at + 8);
    if ((type !== "ftyp" && type !== "moov") || size < 8) break;
    at += size;
    if (type === "moov") break;
  }
  return file.subarray(0, Math.min(at, file.length));
};

/** A file with the init boxes taken off, so that pieces can be joined after one init. */
export const withoutInit = (file: Buffer): Buffer => {
  const kept: Buffer[] = [];
  let at = 0;
  while (at + 8 <= file.length) {
    const size = file.readUInt32BE(at);
    const type = file.toString("latin1", at + 4, at + 8);
    if (size < 8 || at + size > file.length) break;
    if (type !== "ftyp" && type !== "moov") kept.push(file.subarray(at, at + size));
    at += size;
  }
  return Buffer.concat(kept);
};

/** What the recorder said about one closed file. Times are Unix nanoseconds. */
export type RecorderFile = { readonly part: number; readonly n: number; readonly pts: number | null; readonly duration: number; readonly bytes: number };


/** One file of the index that the bucket does not have in this form yet. */
export type IndexWrite = { readonly file: number; readonly key: string; readonly body: string; readonly pieces: number };

/**
 * A track's index of live pieces, kept in files of at most
 * `RELAY_LIVE_INDEX_PIECES` pieces (the contract's "storage layout"). Pieces
 * are listed in the order they were uploaded. Only the newest file grows; a
 * file with a successor is written once more at most, with its last pieces,
 * and then never again: what is rewritten every two seconds stays the same
 * size however long the track runs.
 */
export class LiveIndexBook {
  /** The index's files, oldest first, and how many pieces of each the bucket has. */
  private files: { pieces: RelayLivePiece[]; written: number }[] = [];
  private keys = new Set<string>();

  readonly room: string;
  readonly track: Id;
  readonly kind: "audio" | "video";
  private readonly piecesPerFile: number;

  constructor(room: string, track: Id, kind: "audio" | "video", piecesPerFile: number = RELAY_LIVE_INDEX_PIECES) {
    this.room = room;
    this.track = track;
    this.kind = kind;
    this.piecesPerFile = piecesPerFile;
  }

  /** Where the part's init piece goes. */
  initKey(part: number): string {
    return relayKeys.livePiece(this.room, this.track, part, 0);
  }

  /** Where the recorder's file `n` of a part goes. */
  pieceKey(part: number, n: number): string {
    return relayKeys.livePiece(this.room, this.track, part, n + 1);
  }

  private append(piece: RelayLivePiece) {
    if (this.keys.has(piece.key)) return; // told twice
    this.keys.add(piece.key);
    let last = this.files.at(-1);
    // A full file gets a successor. So does one whose next piece is an init: a part's init stays with its first piece.
    if (last === undefined || last.pieces.length >= this.piecesPerFile || (piece.init && last.pieces.length >= this.piecesPerFile - 1)) {
      last = { pieces: [], written: 0 };
      this.files.push(last);
    }
    last.pieces.push(piece);
  }

  /** The part's init piece is in the bucket. */
  addInit(part: number, bytes: number) {
    this.append({ key: this.initKey(part), init: true, pts: null, duration: 0, bytes });
  }

  /** A file of the recorder's is in the bucket. A file whose time is unknown cannot be found by time and is left out. */
  add(file: RecorderFile) {
    if (file.pts === null) return;
    this.append({ key: this.pieceKey(file.part, file.n), init: false, pts: file.pts, duration: file.duration, bytes: file.bytes });
  }

  /** How many pieces are listed, over all files. */
  get length(): number {
    return this.keys.size;
  }

  /** True when the index in the bucket is older than this. */
  get dirty(): boolean {
    return this.pending().length > 0;
  }

  /**
   * The files to put in the bucket now: each one that has pieces the bucket
   * has not seen. A file is named after its first piece with a time, so one
   * that holds only an init piece so far waits for the piece that follows.
   */
  pending(): IndexWrite[] {
    const writes: IndexWrite[] = [];
    this.files.forEach((file, n) => {
      if (file.written === file.pieces.length) return;
      const first = file.pieces.find((piece) => piece.pts !== null);
      if (first === undefined) return;
      const index: RelayLiveIndex = { version: LIVE_INDEX_VERSION, track: this.track, kind: this.kind, pieces: [...file.pieces] };
      writes.push({ file: n, key: relayKeys.liveIndexFile(this.room, this.track, first.pts! / 1e6), body: JSON.stringify(index), pieces: file.pieces.length });
    });
    return writes;
  }

  /** A write from `pending` reached the bucket. */
  wrote(write: IndexWrite) {
    const file = this.files[write.file];
    if (file && file.written < write.pieces) file.written = write.pieces;
  }

  /** Every piece, for the tests and the measurements. */
  pieces(): RelayLivePiece[] {
    return this.files.flatMap((file) => file.pieces);
  }
}
