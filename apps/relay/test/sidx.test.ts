import { describe, expect, it } from "vitest";
import { FragmentIndexer, fragmentTimes, timescaleOf } from "../src/sidx.ts";

const box = (type: string, ...content: Buffer[]): Buffer => {
  const body = Buffer.concat(content);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, body]);
};
const u32 = (...values: number[]) => {
  const b = Buffer.alloc(4 * values.length);
  values.forEach((v, i) => b.writeUInt32BE(v, 4 * i));
  return b;
};
const u64 = (value: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(value));
  return b;
};
const moov = (timescale: number) => box("moov", box("mvhd", Buffer.alloc(100)), box("trak", box("tkhd", Buffer.alloc(84)), box("mdia", box("mdhd", u32(0, 0, 0, timescale, 0)), box("hdlr", Buffer.alloc(24)))));
const init = (timescale = 90000) => Buffer.concat([box("ftyp", Buffer.alloc(16)), moov(timescale)]);
/** A fragment as the muxer writes it: per-sample durations and sizes in `trun`, a 64-bit `tfdt`. */
const fragment = (decodeTime: number, sampleDurations: number[], mediaBytes: number) =>
  Buffer.concat([
    box(
      "moof",
      box("mfhd", u32(0, 1)),
      box("traf", box("tfhd", u32(0x020000, 1)), box("tfdt", u32(0x01000000), u64(decodeTime)), box("trun", u32(0x000301, sampleDurations.length, 0), ...sampleDurations.map((d) => u32(d, 100)))),
    ),
    box("mdat", Buffer.alloc(mediaBytes, 7)),
  ]);

/** The fields of a `sidx` box, read back. */
const readSidx = (sidx: Buffer) => ({
  size: sidx.readUInt32BE(0),
  type: sidx.toString("latin1", 4, 8),
  version: sidx[8],
  referenceId: sidx.readUInt32BE(12),
  timescale: sidx.readUInt32BE(16),
  earliest: Number(sidx.readBigUInt64BE(20)),
  firstOffset: Number(sidx.readBigUInt64BE(28)),
  references: Array.from({ length: sidx.readUInt16BE(38) }, (_, i) => ({ size: sidx.readUInt32BE(40 + 12 * i), duration: sidx.readUInt32BE(44 + 12 * i), sap: sidx.readUInt32BE(48 + 12 * i) >>> 0 })),
});

describe("reading a fragmented MP4's boxes", () => {
  it("finds the timescale in moov", () => {
    expect(timescaleOf(moov(48000).subarray(8))).toBe(48000);
    expect(timescaleOf(box("moov", box("mvhd", Buffer.alloc(100))).subarray(8))).toBeUndefined();
  });

  it("finds when a fragment starts and how long its samples run", () => {
    const body = fragment(180000, [3000, 3000, 1500], 10);
    expect(fragmentTimes(body.subarray(8, body.readUInt32BE(0)))).toEqual({ decodeTime: 180000, duration: 7500 });
  });

  it("uses the default sample duration when the samples carry none", () => {
    const moof = box("moof", box("traf", box("tfhd", u32(0x020008, 1, 960)), box("tfdt", u32(0, 4800)), box("trun", u32(0x000201, 5, 0), u32(1, 2, 3, 4, 5))));
    expect(fragmentTimes(moof.subarray(8))).toEqual({ decodeTime: 4800, duration: 4800 });
  });
});

describe("indexing a stream of fragments", () => {
  const stream = Buffer.concat([init(), fragment(0, Array(60).fill(3000), 5000), fragment(180000, Array(60).fill(3000), 7000), fragment(360000, Array(30).fill(3000), 2000)]);
  const sizes = [fragment(0, Array(60).fill(3000), 5000).length, fragment(0, Array(60).fill(3000), 7000).length, fragment(0, Array(30).fill(3000), 2000).length];

  it("lists every fragment's size and length, whatever the chunks it arrives in", () => {
    for (const chunkSize of [stream.length, 4096, 7, 1]) {
      const indexer = new FragmentIndexer();
      for (let at = 0; at < stream.length; at += chunkSize) indexer.push(stream.subarray(at, at + chunkSize));
      expect(indexer.firstFragmentAt).toBe(init().length);
      expect(indexer.fragmentCount).toBe(3);
      const sidx = readSidx(indexer.sidx()!);
      expect(sidx).toMatchObject({ type: "sidx", version: 1, referenceId: 1, timescale: 90000, earliest: 0, firstOffset: 0 });
      expect(sidx.size).toBe(40 + 12 * 3);
      // Each lasts until the next starts; the last as long as its own samples.
      expect(sidx.references).toEqual([
        { size: sizes[0], duration: 180000, sap: 0x90000000 },
        { size: sizes[1], duration: 180000, sap: 0x90000000 },
        { size: sizes[2], duration: 90000, sap: 0x90000000 },
      ]);
      // The sizes are the whole of what follows the init boxes: a reader can find any fragment by adding them up.
      expect(sidx.references.reduce((n, r) => n + r.size, 0)).toBe(stream.length - init().length);
    }
  });

  it("knows where the init boxes end before the first fragment is over", () => {
    const indexer = new FragmentIndexer();
    indexer.push(stream.subarray(0, init().length - 1));
    expect(indexer.firstFragmentAt).toBeUndefined();
    indexer.push(stream.subarray(init().length - 1, init().length + 8));
    expect(indexer.firstFragmentAt).toBe(init().length);
  });

  it("starts the index at the first fragment's time when the file does not start at zero", () => {
    const indexer = new FragmentIndexer();
    indexer.push(Buffer.concat([init(), fragment(90000, [3000], 10), fragment(93000, [3000], 10)]));
    expect(readSidx(indexer.sidx()!)).toMatchObject({ earliest: 90000, references: [{ duration: 3000 }, { duration: 3000 }] });
  });

  it("steps over a box whose size needs 64 bits", () => {
    const big = Buffer.alloc(16 + 50);
    big.writeUInt32BE(1, 0);
    big.write("free", 4, "latin1");
    big.writeBigUInt64BE(66n, 8);
    const indexer = new FragmentIndexer();
    indexer.push(Buffer.concat([init(), big, fragment(0, [3000], 10)]));
    expect(indexer.firstFragmentAt).toBe(init().length + 66);
    expect(readSidx(indexer.sidx()!).references).toHaveLength(1);
  });

  it("gives no index, not a wrong one, for a stream it cannot index", () => {
    const empty = new FragmentIndexer();
    empty.push(init());
    expect(empty.sidx()).toBeUndefined();
    const noTimescale = new FragmentIndexer();
    noTimescale.push(Buffer.concat([box("ftyp", Buffer.alloc(8)), fragment(0, [1], 1)]));
    expect(noTimescale.sidx()).toBeUndefined();
    const noTime = new FragmentIndexer();
    noTime.push(Buffer.concat([init(), box("moof", box("mfhd", u32(0, 1))), box("mdat", Buffer.alloc(4))]));
    expect(noTime.sidx()).toBeUndefined();
  });
});
