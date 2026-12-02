// What the converter needs to know of Opus (RFC 6716, 3.1): how long a packet
// is, from its first byte, and what to put in the place of a packet that never
// came so that the sound after it keeps its time.
//
// Why: a file's sound is played sample after sample, whatever the timestamps
// between them say. A lost 20 ms packet therefore made everything after it in
// the same fragment play 20 ms early, up to 59 ms after three (D45). In its
// place now goes an Opus packet of one byte, a frame of length zero, which
// RFC 6716 (3.2.1) defines as a lost frame: a decoder fills it with its
// concealment, as long as the frame size its first byte names.
import type { RtpPacket } from "./packets.ts";

/** Samples of one frame at 48 kHz for each of the 32 configurations of the first byte (RFC 6716, table 2). */
const frameSamples = (config: number): number => {
  if (config < 12) return [480, 960, 1920, 2880][config % 4]!; // SILK: 10, 20, 40, 60 ms
  if (config < 16) return [480, 960][config % 2]!; // hybrid: 10, 20 ms
  return [120, 240, 480, 960][config % 4]!; // CELT: 2.5, 5, 10, 20 ms
};

/** Where an RTP packet's payload starts: after the header, its CSRCs and its extension (RFC 3550, 5.1 and 5.3.1). */
export const rtpPayloadAt = (packet: Uint8Array): number | undefined => {
  if (packet.length < 12) return undefined;
  let at = 12 + 4 * (packet[0]! & 0x0f);
  if (packet[0]! & 0x10) {
    if (at + 4 > packet.length) return undefined;
    at += 4 + 4 * ((packet[at + 2]! << 8) | packet[at + 3]!);
  }
  return at <= packet.length ? at : undefined;
};

/** The length of one Opus packet in samples at 48 kHz (its frame size times its frame count), or undefined when it cannot be read. */
export const opusPacketSamples = (payload: Uint8Array): number | undefined => {
  if (payload.length < 1) return undefined;
  const toc = payload[0]!;
  const frames = [1, 2, 2, payload.length >= 2 ? payload[1]! & 0x3f : 0][toc & 0x03]!;
  return frames > 0 ? frames * frameSamples(toc >> 3) : undefined;
};

/**
 * The packets to put where packets of an Opus track never came, between
 * `before` and `after` (consecutive in what was received, in sending order):
 * one lost frame per frame of time the gap holds, as long as frames of
 * `before`, at its timestamps, never more than the missing sequence numbers
 * could have carried. None when no sequence number is missing (a sender that
 * stopped sending, as one that pauses or uses DTX does, leaves its gap alone,
 * since then nothing was lost), or when the packets cannot be read.
 * `RtpPacket.sequence` and `.timestamp` are unwrapped, as `PacketOrderer`
 * gives them.
 */
export const opusFillers = (before: RtpPacket, after: RtpPacket): RtpPacket[] => {
  const missing = after.sequence - before.sequence - 1;
  if (missing <= 0) return [];
  const at = rtpPayloadAt(before.bytes);
  if (at === undefined || at >= before.bytes.length) return [];
  const toc = before.bytes[at]!;
  const frame = frameSamples(toc >> 3);
  const length = opusPacketSamples(before.bytes.subarray(at));
  if (length === undefined) return [];
  const gap = after.timestamp - (before.timestamp + length);
  const count = Math.min(Math.floor(gap / frame), missing * Math.round(length / frame));
  if (count <= 0) return [];
  return Array.from({ length: count }, (_, n) => {
    const bytes = Buffer.alloc(13);
    // Version 2, no padding, no extension, no CSRC; the payload type without the marker; the same SSRC.
    bytes[0] = 0x80;
    bytes[1] = before.bytes[1]! & 0x7f;
    const timestamp = before.timestamp + length + n * frame;
    bytes.writeUInt16BE((before.sequence + 1 + n) & 0xffff, 2);
    bytes.writeUInt32BE(timestamp % 2 ** 32, 4);
    before.bytes.copy(bytes, 8, 8, 12);
    // Code 0 (one frame) with the same configuration and channels: a frame of length zero.
    bytes[12] = toc & 0xfc;
    const share = (n + 1) / (count + 1);
    return { arrivalMicros: before.arrivalMicros + share * (after.arrivalMicros - before.arrivalMicros), sequence: before.sequence + 1 + n, timestamp, bytes };
  });
};
