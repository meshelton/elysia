import { describe, expect, it } from "vitest";
import { opusFillers, opusPacketSamples, rtpPayloadAt } from "../src/opus.ts";
import type { RtpPacket } from "../src/packets.ts";

const packet = (sequence: number, timestamp: number, toc: number, options: { extension?: boolean; arrivalMicros?: number; marker?: boolean } = {}): RtpPacket => {
  const extension = options.extension ? Buffer.from([0xbe, 0xde, 0, 1, 0x10, 0xff, 0, 0]) : Buffer.alloc(0);
  const header = Buffer.alloc(12);
  header[0] = options.extension ? 0x90 : 0x80;
  header[1] = 111 | (options.marker ? 0x80 : 0);
  header.writeUInt16BE(sequence & 0xffff, 2);
  header.writeUInt32BE(timestamp % 2 ** 32, 4);
  header.writeUInt32BE(0xdeadbeef, 8);
  return { arrivalMicros: options.arrivalMicros ?? timestamp * (1e6 / 48_000), sequence, timestamp, bytes: Buffer.concat([header, extension, Buffer.from([toc, 1, 2, 3])]) };
};

/** First bytes: configuration in the top five bits, then the stereo bit, then the frame-count code. */
const toc = (config: number, code = 0, stereo = false) => (config << 3) | (stereo ? 4 : 0) | code;

describe("Opus packets", () => {
  it("are as long as their frame size times their frame count", () => {
    expect(opusPacketSamples(Buffer.from([toc(31)]))).toBe(960); // CELT 20 ms
    expect(opusPacketSamples(Buffer.from([toc(15, 0, true)]))).toBe(960); // hybrid 20 ms, as browsers send
    expect(opusPacketSamples(Buffer.from([toc(1)]))).toBe(960); // SILK 20 ms
    expect(opusPacketSamples(Buffer.from([toc(3)]))).toBe(2880); // SILK 60 ms
    expect(opusPacketSamples(Buffer.from([toc(16)]))).toBe(120); // CELT 2.5 ms
    expect(opusPacketSamples(Buffer.from([toc(31, 1)]))).toBe(1920); // two frames
    expect(opusPacketSamples(Buffer.from([toc(31, 3), 3]))).toBe(2880); // code 3: the count is in the second byte
    expect(opusPacketSamples(Buffer.from([toc(31, 3)]))).toBeUndefined();
    expect(opusPacketSamples(Buffer.alloc(0))).toBeUndefined();
  });

  it("start after the RTP header, its CSRCs and its extension", () => {
    expect(rtpPayloadAt(packet(1, 0, 0).bytes)).toBe(12);
    expect(rtpPayloadAt(packet(1, 0, 0, { extension: true }).bytes)).toBe(20);
    const csrc = Buffer.alloc(20);
    csrc[0] = 0x82;
    expect(rtpPayloadAt(csrc)).toBe(20);
    expect(rtpPayloadAt(Buffer.alloc(8))).toBeUndefined();
  });
});

describe("filling lost sound packets", () => {
  it("puts one lost frame in each lost packet's place, at its timestamp, with the same configuration and SSRC", () => {
    const before = packet(10, 9600, toc(15, 0, true), { extension: true, arrivalMicros: 1_000_000 });
    const after = packet(13, 9600 + 3 * 960, toc(15, 0, true), { arrivalMicros: 1_060_000 });
    const fillers = opusFillers(before, after);
    expect(fillers.map((f) => [f.sequence, f.timestamp])).toEqual([[11, 10_560], [12, 11_520]]);
    expect(fillers.map((f) => f.arrivalMicros)).toEqual([1_020_000, 1_040_000]);
    for (const filler of fillers) {
      expect(filler.bytes).toHaveLength(13);
      expect(filler.bytes[0]).toBe(0x80);
      expect(filler.bytes[1]).toBe(111);
      expect(filler.bytes.readUInt32BE(8)).toBe(0xdeadbeef);
      expect(filler.bytes[12]).toBe(toc(15, 0, true));
      expect(opusPacketSamples(filler.bytes.subarray(12))).toBe(960);
    }
  });

  it("fills a lost 60 ms packet with three frames of the size before it, and a two-frame packet's loss with two", () => {
    expect(opusFillers(packet(1, 0, toc(31)), packet(3, 2 * 960 + 2880, toc(3)))).toHaveLength(1);
    expect(opusFillers(packet(1, 0, toc(3)), packet(3, 2 * 2880, toc(3)))).toHaveLength(1);
    expect(opusFillers(packet(1, 0, toc(31, 1)), packet(3, 4 * 960, toc(31, 1)))).toHaveLength(2);
  });

  it("fills only what the missing numbers could have carried, and nothing when no number is missing", () => {
    // One packet lost inside a pause of a second: one frame, the rest of the gap stays a gap.
    expect(opusFillers(packet(1, 0, toc(31)), packet(3, 48_000, toc(31)))).toHaveLength(1);
    // A pause with every number there.
    expect(opusFillers(packet(1, 0, toc(31)), packet(2, 48_000, toc(31)))).toEqual([]);
    // Numbers missing but no time for them (the sender's clock went back): nothing.
    expect(opusFillers(packet(1, 48_000, toc(31)), packet(4, 960, toc(31)))).toEqual([]);
    // A packet that cannot be read.
    const empty = { ...packet(1, 0, 0), bytes: packet(1, 0, 0).bytes.subarray(0, 12) };
    expect(opusFillers(empty, packet(3, 2 * 960, toc(31)))).toEqual([]);
  });

  it("carries the timestamps past 2^32 as the orderer unwraps them", () => {
    const start = 2 ** 32 - 960;
    const [filler] = opusFillers(packet(70_000, start, toc(31)), packet(70_002, start + 1920, toc(31)));
    expect(filler!.timestamp).toBe(2 ** 32);
    expect(filler!.bytes.readUInt32BE(4)).toBe(0);
    expect(filler!.bytes.readUInt16BE(2)).toBe(70_001 & 0xffff);
  });
});
