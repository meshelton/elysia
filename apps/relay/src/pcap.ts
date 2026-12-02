// The packet log is standard pcap, so Wireshark opens it and GStreamer's
// `pcapparse` reads it. Each RTP packet is wrapped in a made-up IPv4 + UDP
// header whose port says which track it belongs to; RTCP sender reports for a
// track are written on the same port (they are told apart by payload type, as
// with rtcp-mux). Times are when the packet reached the relay, in microseconds.

const LINKTYPE_RAW_IP = 101;

/** The 24-byte header that starts every pcap file. */
export const fileHeader = (): Buffer => {
  const b = Buffer.alloc(24);
  b.writeUInt32LE(0xa1b2c3d4, 0); // microsecond timestamps
  b.writeUInt16LE(2, 4);
  b.writeUInt16LE(4, 6);
  b.writeUInt32LE(65535, 16); // longest packet kept
  b.writeUInt32LE(LINKTYPE_RAW_IP, 20);
  return b;
};

/** Bytes a record adds in front of the RTP packet: pcap record, IPv4 and UDP headers. */
export const RECORD_OVERHEAD = 16 + 20 + 8;

/** Writes one record at `offset` of `into`, and returns the offset after it. */
export const writeRecord = (into: Buffer, offset: number, timeMicros: number, port: number, payload: Uint8Array): number => {
  const ipLength = 20 + 8 + payload.length;
  into.writeUInt32LE(Math.floor(timeMicros / 1e6), offset);
  into.writeUInt32LE(Math.floor(timeMicros % 1e6), offset + 4);
  into.writeUInt32LE(ipLength, offset + 8);
  into.writeUInt32LE(ipLength, offset + 12);
  const ip = offset + 16;
  into[ip] = 0x45; // IPv4, header of five words
  into[ip + 1] = 0;
  into.writeUInt16BE(ipLength, ip + 2);
  into.writeUInt32BE(0, ip + 4); // id, flags, fragment
  into[ip + 8] = 64; // ttl
  into[ip + 9] = 17; // UDP
  into.writeUInt16BE(0, ip + 10);
  into.writeUInt32BE(0x0a000001, ip + 12); // 10.0.0.1
  into.writeUInt32BE(0x0a000002, ip + 16); // 10.0.0.2
  let sum = 0;
  for (let i = 0; i < 20; i += 2) sum += into.readUInt16BE(ip + i);
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
  into.writeUInt16BE(~sum & 0xffff, ip + 10);
  const udp = ip + 20;
  into.writeUInt16BE(port, udp);
  into.writeUInt16BE(port, udp + 2);
  into.writeUInt16BE(8 + payload.length, udp + 4);
  into.writeUInt16BE(0, udp + 6); // no checksum
  into.set(payload, udp + 8);
  return udp + 8 + payload.length;
};

/** An RTCP sender report with no report blocks, as a publisher would have sent it. */
export const senderReport = (sr: { ssrc: number; ntpSec: number; ntpFrac: number; rtpTs: number; packetCount: number; octetCount: number }): Buffer => {
  const b = Buffer.alloc(28);
  b[0] = 0x80;
  b[1] = 200;
  b.writeUInt16BE(6, 2); // length in words, minus one
  b.writeUInt32BE(sr.ssrc >>> 0, 4);
  b.writeUInt32BE(sr.ntpSec >>> 0, 8);
  b.writeUInt32BE(sr.ntpFrac >>> 0, 12);
  b.writeUInt32BE(sr.rtpTs >>> 0, 16);
  b.writeUInt32BE(sr.packetCount >>> 0, 20);
  b.writeUInt32BE(sr.octetCount >>> 0, 24);
  return b;
};

export type PcapRecord = { timeMicros: number; port: number; payload: Buffer };

/**
 * Reads the records of one pcap file written by this module. A file cut off
 * mid-record (the relay died while writing) yields the whole records before the cut.
 */
export const readRecords = (file: Buffer): PcapRecord[] => {
  const records: PcapRecord[] = [];
  let at = 24;
  while (at + 16 <= file.length) {
    const length = file.readUInt32LE(at + 8);
    if (at + 16 + length > file.length) break;
    const timeMicros = file.readUInt32LE(at) * 1e6 + file.readUInt32LE(at + 4);
    const udp = at + 16 + 20;
    records.push({ timeMicros, port: file.readUInt16BE(udp + 2), payload: file.subarray(udp + 8, at + 16 + length) });
    at += 16 + length;
  }
  return records;
};

/** RTCP packet types sit where RTP has marker + payload type; 192..223 cannot be RTP here. */
export const isRtcp = (packet: Uint8Array): boolean => packet.length >= 2 && packet[1]! >= 192 && packet[1]! <= 223;

/**
 * An RTP packet without its header extension (RFC 3550, 5.3.1): the X bit
 * cleared and the extension block cut out; everything else as it was. A packet
 * that has none, or is too short to be read, is returned as it is. The
 * converter feeds GStreamer packets without extensions, because its
 * depayloaders (1.26) can abort on them and nothing downstream reads them.
 */
export const withoutHeaderExtension = (packet: Buffer): Buffer => {
  if (packet.length < 12 || (packet[0]! & 0x10) === 0) return packet;
  const extensionAt = 12 + 4 * (packet[0]! & 0x0f);
  if (extensionAt + 4 > packet.length) return packet;
  const payloadAt = extensionAt + 4 + 4 * packet.readUInt16BE(extensionAt + 2);
  if (payloadAt > packet.length) return packet;
  const out = Buffer.concat([packet.subarray(0, extensionAt), packet.subarray(payloadAt)]);
  out[0] = out[0]! & ~0x10;
  return out;
};
