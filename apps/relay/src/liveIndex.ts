// The bookkeeping of one track's live pieces: which objects a recorder file
// becomes, and the index that lists them (`RelayLiveIndex`). Plain data; the
// uploading is in liveRecorder.ts.
//
// The recorder's files of a part are 00000.m4s, 00001.m4s, ... and each is the
// init boxes followed by one fragment. In the bucket a part is
//   <part>/00000.m4s   the init boxes alone (taken from the first file)
//   <part>/00001.m4s   the recorder's file 0, whole
//   <part>/00002.m4s   the recorder's file 1, ...
// so object n + 1 is file n, and every object from 1 on plays by itself.
import { type Id, type RelayLiveIndex, type RelayLivePiece, relayKeys } from "@smash-clips/core";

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

export class LiveIndexBook {
  private pieces: RelayLivePiece[] = [];
  /** True when the index in the bucket is older than this. */
  dirty = false;

  readonly room: string;
  readonly track: Id;
  readonly kind: "audio" | "video";

  constructor(room: string, track: Id, kind: "audio" | "video") {
    this.room = room;
    this.track = track;
    this.kind = kind;
  }

  /** Where the part's init piece goes. */
  initKey(part: number): string {
    return relayKeys.livePiece(this.room, this.track, part, 0);
  }

  /** Where the recorder's file `n` of a part goes. */
  pieceKey(part: number, n: number): string {
    return relayKeys.livePiece(this.room, this.track, part, n + 1);
  }

  private insert(piece: RelayLivePiece, order: number) {
    // Uploads finish in order, but nothing here depends on it: oldest first, by part and number.
    const orderOf = (key: string): number => {
      const [part = "0", name = "0"] = key.split("/").slice(-2);
      return Number(part) * 1e6 + Number(name.split(".")[0]);
    };
    let at = this.pieces.length;
    while (at > 0 && orderOf(this.pieces[at - 1]!.key) > order) at--;
    if (this.pieces[at - 1]?.key === piece.key) return; // told twice
    this.pieces.splice(at, 0, piece);
    this.dirty = true;
  }

  /** The part's init piece is in the bucket. */
  addInit(part: number, bytes: number) {
    this.insert({ key: this.initKey(part), init: true, pts: null, duration: 0, bytes }, part * 1e6);
  }

  /** A file of the recorder's is in the bucket. A file whose time is unknown cannot be found by time and is left out. */
  add(file: RecorderFile) {
    if (file.pts === null) return;
    this.insert({ key: this.pieceKey(file.part, file.n), init: false, pts: file.pts, duration: file.duration, bytes: file.bytes }, file.part * 1e6 + file.n + 1);
  }

  get length(): number {
    return this.pieces.length;
  }

  index(): RelayLiveIndex {
    return { version: LIVE_INDEX_VERSION, track: this.track, kind: this.kind, pieces: [...this.pieces] };
  }
}
