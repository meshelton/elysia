// Plain functions over the packets of one track taken from the packet log:
// putting them back in order, and working out when the track ran on the
// relay's clock. No codec is parsed here; turning packets into a playable file
// is GStreamer's job (src/convert.ts).
import type { PcapRecord } from "./pcap.ts";

export type RtpPacket = {
  /** When the packet reached the relay, microseconds since 1970. */
  arrivalMicros: number;
  /** Sequence number unwrapped past 65535, so it only ever grows. */
  sequence: number;
  /** RTP timestamp unwrapped past 2^32. */
  timestamp: number;
  marker: boolean;
  bytes: Buffer;
};

export type SenderReportSeen = { arrivalMicros: number; ssrc: number; ntpMicros: number; rtpTimestamp: number };

const NTP_TO_UNIX_SECONDS = 2208988800;

/** Reads the sender reports that the relay wrote into the log for a track. */
export const senderReports = (records: PcapRecord[]): SenderReportSeen[] =>
  records
    .filter((r) => r.payload.length >= 28 && r.payload[1] === 200)
    .map((r) => ({
      arrivalMicros: r.timeMicros,
      ssrc: r.payload.readUInt32BE(4),
      ntpMicros: (r.payload.readUInt32BE(8) - NTP_TO_UNIX_SECONDS) * 1e6 + (r.payload.readUInt32BE(12) / 2 ** 32) * 1e6,
      rtpTimestamp: r.payload.readUInt32BE(16),
    }));

/**
 * The RTP packets of a track in sending order: sequence numbers and timestamps
 * unwrapped, packets that arrived late (resent after a loss) moved to their
 * place, duplicates dropped. Also says how many arrived out of order and how
 * many never came.
 */
export const inOrder = (records: PcapRecord[]): { packets: RtpPacket[]; reordered: number; duplicates: number; missing: number } => {
  const packets: RtpPacket[] = [];
  let highestSequence: number | undefined;
  let lastTimestamp: number | undefined;
  let reordered = 0;
  for (const record of records) {
    const bytes = record.payload;
    if (bytes.length < 12 || (bytes[1]! >= 192 && bytes[1]! <= 223)) continue; // RTCP
    const raw = bytes.readUInt16BE(2);
    let sequence = raw;
    if (highestSequence !== undefined) {
      sequence = (highestSequence & ~0xffff) + raw;
      if (sequence - highestSequence > 0x8000) sequence -= 0x10000;
      else if (highestSequence - sequence > 0x8000) sequence += 0x10000;
      if (sequence < highestSequence) reordered++;
    }
    highestSequence = Math.max(highestSequence ?? sequence, sequence);
    const rawTimestamp = bytes.readUInt32BE(4);
    let timestamp = rawTimestamp;
    if (lastTimestamp !== undefined) {
      timestamp = Math.floor(lastTimestamp / 2 ** 32) * 2 ** 32 + rawTimestamp;
      if (timestamp - lastTimestamp > 2 ** 31) timestamp -= 2 ** 32;
      else if (lastTimestamp - timestamp > 2 ** 31) timestamp += 2 ** 32;
    }
    lastTimestamp = timestamp;
    packets.push({ arrivalMicros: record.timeMicros, sequence, timestamp, marker: (bytes[1]! & 0x80) !== 0, bytes });
  }
  packets.sort((a, b) => a.sequence - b.sequence);
  const unique: RtpPacket[] = [];
  for (const packet of packets) if (unique.at(-1)?.sequence !== packet.sequence) unique.push(packet);
  const span = unique.length > 0 ? unique.at(-1)!.sequence - unique[0]!.sequence + 1 : 0;
  return { packets: unique, reordered, duplicates: packets.length - unique.length, missing: span - unique.length };
};

/**
 * When RTP timestamp zero of this track happened on the relay's clock, in
 * microseconds. Every packet gives an estimate (its arrival minus its
 * timestamp); network delay only ever makes an estimate later, so a low
 * percentile is the one least disturbed by jitter.
 */
export const timestampZeroOnRelayClock = (packets: RtpPacket[], clockRate: number): number => {
  const estimates = packets.map((p) => p.arrivalMicros - (p.timestamp / clockRate) * 1e6).sort((a, b) => a - b);
  return estimates[Math.floor(estimates.length * 0.05)] ?? 0;
};

/**
 * The same instant according to the publisher: its sender reports pair an RTP
 * timestamp with its own clock. Two tracks from one publisher (a feed's picture
 * and sound) are lined up exactly by this, whatever the network did. Returns
 * undefined when no usable report was seen.
 */
export const timestampZeroOnPublisherClock = (reports: SenderReportSeen[], packets: RtpPacket[], clockRate: number): number | undefined => {
  if (reports.length === 0 || packets.length === 0) return undefined;
  const estimates: number[] = [];
  for (const report of reports) {
    // Unwrap the report's 32-bit timestamp next to the packets'.
    const near = packets[Math.floor(packets.length / 2)]!.timestamp;
    let timestamp = Math.floor(near / 2 ** 32) * 2 ** 32 + report.rtpTimestamp;
    if (timestamp - near > 2 ** 31) timestamp -= 2 ** 32;
    else if (near - timestamp > 2 ** 31) timestamp += 2 ** 32;
    estimates.push(report.ntpMicros - (timestamp / clockRate) * 1e6);
  }
  estimates.sort((a, b) => a - b);
  return estimates[Math.floor(estimates.length / 2)];
};
