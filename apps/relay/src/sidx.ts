// A fragment index for the per-track files, so that a reader can seek in one
// over HTTP range requests without fetching it all.
//
// GStreamer's muxer writes a fragmented MP4 as a stream: the init boxes, then
// a `moof` and its `mdat` every two seconds. A reader that wants second 9000
// of such a file has to walk it fragment by fragment (ffmpeg makes a request
// per fragment) unless the file says where its fragments are. The standard
// way is a `sidx` box in front of the first fragment (ISO/IEC 14496-12,
// 8.16.3), which ffmpeg, browsers and DASH tools all read. It can only be
// written once every fragment's size is known, so the indexer here watches
// the stream go by, noting where each fragment starts, when and how long it
// is; convert.ts holds the start of the file back and uploads it last, with
// the index put in. This reads box headers and three boxes' fields (`mdhd`,
// `tfhd`/`tfdt`, `trun`); it never touches the media.

type Fragment = { offset: number; decodeTime: number | undefined; duration: number | undefined };

/** The children of a box's body, by type. */
const children = (body: Buffer, from = 0, to = body.length): { type: string; start: number; end: number }[] => {
  const found: { type: string; start: number; end: number }[] = [];
  let at = from;
  while (at + 8 <= to) {
    const size = body.readUInt32BE(at);
    if (size < 8 || at + size > to) break;
    found.push({ type: body.toString("latin1", at + 4, at + 8), start: at + 8, end: at + size });
    at += size;
  }
  return found;
};
const child = (body: Buffer, type: string, from = 0, to = body.length) => children(body, from, to).find((box) => box.type === type);

/** The media timescale in a `moov` box's body (its first track's `mdhd`). */
export const timescaleOf = (moov: Buffer): number | undefined => {
  const trak = child(moov, "trak");
  const mdia = trak && child(moov, "mdia", trak.start, trak.end);
  const mdhd = mdia && child(moov, "mdhd", mdia.start, mdia.end);
  if (!mdhd) return undefined;
  // Version and flags, then two times (4 or 8 bytes each), then the timescale.
  const at = mdhd.start + (moov[mdhd.start] === 1 ? 20 : 12);
  return at + 4 <= mdhd.end ? moov.readUInt32BE(at) : undefined;
};

/** When a fragment starts (`tfdt`) and how long it is (its samples' durations), from a `moof` box's body, in the track's timescale. */
export const fragmentTimes = (moof: Buffer): { decodeTime: number | undefined; duration: number | undefined } => {
  const traf = child(moof, "traf");
  if (!traf) return { decodeTime: undefined, duration: undefined };
  let decodeTime: number | undefined;
  let defaultDuration: number | undefined;
  let duration: number | undefined;
  for (const box of children(moof, traf.start, traf.end)) {
    const flags = moof.readUInt32BE(box.start) & 0xffffff;
    if (box.type === "tfdt") {
      decodeTime = moof[box.start] === 1 ? Number(moof.readBigUInt64BE(box.start + 4)) : moof.readUInt32BE(box.start + 4);
    } else if (box.type === "tfhd") {
      // Track id, then what the flags say is there: base data offset, sample description index, default sample duration.
      let at = box.start + 8;
      if (flags & 0x1) at += 8;
      if (flags & 0x2) at += 4;
      if (flags & 0x8 && at + 4 <= box.end) defaultDuration = moof.readUInt32BE(at);
    } else if (box.type === "trun") {
      const count = moof.readUInt32BE(box.start + 4);
      let at = box.start + 8;
      if (flags & 0x1) at += 4; // data offset
      if (flags & 0x4) at += 4; // first sample flags
      const each = (flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
      if (flags & 0x100) {
        if (at + count * each > box.end) continue;
        let sum = 0;
        for (let i = 0; i < count; i++) sum += moof.readUInt32BE(at + i * each);
        duration = (duration ?? 0) + sum;
      } else if (defaultDuration !== undefined) {
        duration = (duration ?? 0) + count * defaultDuration;
      }
    }
  }
  return { decodeTime, duration };
};

/**
 * Watches a fragmented MP4 go by, in chunks of any size, and remembers where
 * its fragments are. Holds only box headers and the `moov` and `moof` boxes
 * themselves (small); the media in `mdat` is counted, not kept.
 */
export class FragmentIndexer {
  private position = 0;
  /** Bytes of the box header being read, or of the box being kept. */
  private partial: Buffer[] = [];
  private partialBytes = 0;
  /** The box the stream is inside: how many of its bytes are still to come, and whether they are kept. */
  private inside: { type: string; remaining: number; keep: boolean } | undefined;
  private fragments: Fragment[] = [];
  private timescale: number | undefined;
  /** Where the first fragment starts: everything before it is the init boxes. Undefined until it has been seen. */
  firstFragmentAt: number | undefined;

  push(chunk: Buffer) {
    let at = 0;
    while (at < chunk.length) {
      if (!this.inside) {
        // A box header: 8 bytes, or 16 when the size does not fit in 32 bits.
        const have = this.partialBytes;
        const head = have >= 8 ? Buffer.concat(this.partial, have) : undefined;
        const needed = head && head.readUInt32BE(0) === 1 ? 16 : 8;
        const take = Math.min(needed - have, chunk.length - at);
        this.partial.push(chunk.subarray(at, at + take));
        this.partialBytes += take;
        at += take;
        if (this.partialBytes < needed) continue;
        const header = Buffer.concat(this.partial, this.partialBytes);
        if (this.partialBytes === 8 && header.readUInt32BE(0) === 1) continue; // the long size follows
        const size = header.readUInt32BE(0) === 1 ? Number(header.readBigUInt64BE(8)) : header.readUInt32BE(0);
        const type = header.toString("latin1", 4, 8);
        const start = this.position + at - header.length;
        if (type === "moof") {
          this.firstFragmentAt ??= start;
          this.fragments.push({ offset: start, decodeTime: undefined, duration: undefined });
        }
        // A size of zero means "to the end of the file"; nothing more can be indexed after it.
        this.inside = { type, remaining: size === 0 ? Infinity : Math.max(0, size - header.length), keep: type === "moov" || type === "moof" };
        this.partial = [];
        this.partialBytes = 0;
        if (this.inside.remaining === 0) this.inside = undefined;
        continue;
      }
      const take = Math.min(this.inside.remaining, chunk.length - at);
      if (this.inside.keep) {
        this.partial.push(chunk.subarray(at, at + take));
        this.partialBytes += take;
      }
      at += take;
      this.inside.remaining -= take;
      if (this.inside.remaining === 0) {
        if (this.inside.keep) {
          const body = Buffer.concat(this.partial, this.partialBytes);
          if (this.inside.type === "moov") this.timescale ??= timescaleOf(body);
          else Object.assign(this.fragments.at(-1)!, fragmentTimes(body));
        }
        this.partial = [];
        this.partialBytes = 0;
        this.inside = undefined;
      }
    }
    this.position += chunk.length;
  }

  get fragmentCount(): number {
    return this.fragments.length;
  }

  /**
   * The `sidx` box for the whole stream, to be put right before the first
   * fragment. Undefined when the stream cannot be indexed (no fragment, or a
   * timescale or a time that could not be read): the file is then written
   * without one, and still plays.
   */
  sidx(): Buffer | undefined {
    const { fragments, timescale } = this;
    if (fragments.length === 0 || !timescale || fragments.some((f) => f.decodeTime === undefined)) return undefined;
    const sizes = fragments.map((f, i) => (fragments[i + 1]?.offset ?? this.position) - f.offset);
    // A fragment lasts until the next one starts; the last one as long as its samples say (or as the one before it).
    const durations = fragments.map((f, i) => (fragments[i + 1] ? fragments[i + 1]!.decodeTime! - f.decodeTime! : (f.duration ?? 0)));
    if (durations.at(-1) === 0 && durations.length > 1) durations[durations.length - 1] = durations.at(-2)!;
    if (sizes.some((size) => size <= 0 || size >= 2 ** 31) || durations.some((d) => d < 0 || d >= 2 ** 32)) return undefined;
    const box = Buffer.alloc(12 + 4 + 4 + 8 + 8 + 2 + 2 + 12 * fragments.length);
    box.writeUInt32BE(box.length, 0);
    box.write("sidx", 4, "latin1");
    box.writeUInt32BE(0x01000000, 8); // version 1: 64-bit times
    box.writeUInt32BE(1, 12); // reference id: the one track
    box.writeUInt32BE(timescale, 16);
    box.writeBigUInt64BE(BigInt(fragments[0]!.decodeTime!), 20); // earliest presentation time
    box.writeBigUInt64BE(0n, 28); // the first fragment follows this box at once
    box.writeUInt16BE(0, 36);
    box.writeUInt16BE(fragments.length, 38);
    fragments.forEach((_, i) => {
      const at = 40 + 12 * i;
      box.writeUInt32BE(sizes[i]!, at); // a reference to media, and its size
      box.writeUInt32BE(durations[i]!, at + 4);
      box.writeUInt32BE(0x90000000, at + 8); // starts with a sync sample (type 1), at its very start
    });
    return box;
  }
}
