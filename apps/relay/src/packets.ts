// Plain functions over the packets of one track taken from the packet log, as
// a stream: putting them back in sending order within a bounded window, and
// placing them on the relay's clock. No codec is parsed here; turning packets
// into a playable file is GStreamer's job (src/convert.ts).
import type { PcapRecord } from "./pcap.ts";

export type RtpPacket = {
  /** When the packet reached the relay, microseconds since 1970. */
  arrivalMicros: number;
  /** Sequence number unwrapped past 65535, so it only ever grows. */
  sequence: number;
  /** RTP timestamp unwrapped past 2^32. */
  timestamp: number;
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
 * Puts a track's packets back in sending order as they stream past.
 *
 * mediasoup hands us packets in the order it received them: a packet resent
 * after a loss arrives late and out of place. A packet is therefore held
 * until `windowMicros` of later arrivals have been seen, and then released in
 * sequence order; by then a resent copy has had its chance. Duplicates are
 * dropped. A packet that arrives after its place has already been released
 * is dropped too and counted (`tooLate`): with a window as long as the live
 * recorder's jitter buffer and more, that is a packet no player would have
 * waited for either.
 */
export class PacketOrderer {
  private held: RtpPacket[] = []; // by sequence, ascending
  private highestSequence: number | undefined;
  private lastTimestamp: number | undefined;
  private lastReleased: number | undefined;
  private newestArrival = -Infinity;
  /** Packets that arrived behind a later one. */
  reordered = 0;
  duplicates = 0;
  tooLate = 0;
  /** Sequence numbers that were never seen, counted as the packets around them are released. */
  missing = 0;
  released = 0;

  private readonly windowMicros: number;

  constructor(windowMicros = 2_000_000) {
    this.windowMicros = windowMicros;
  }

  /** Takes the next packet of the log and returns the packets that are now safe to release, in order. */
  push(record: { timeMicros: number; payload: Buffer }): RtpPacket[] {
    const bytes = record.payload;
    if (bytes.length < 12) return [];
    const raw = bytes.readUInt16BE(2);
    let sequence = raw;
    if (this.highestSequence !== undefined) {
      sequence = (this.highestSequence & ~0xffff) + raw;
      if (sequence - this.highestSequence > 0x8000) sequence -= 0x10000;
      else if (this.highestSequence - sequence > 0x8000) sequence += 0x10000;
      if (sequence < this.highestSequence) this.reordered++;
    }
    this.highestSequence = Math.max(this.highestSequence ?? sequence, sequence);

    const rawTimestamp = bytes.readUInt32BE(4);
    let timestamp = rawTimestamp;
    if (this.lastTimestamp !== undefined) {
      timestamp = Math.floor(this.lastTimestamp / 2 ** 32) * 2 ** 32 + rawTimestamp;
      if (timestamp - this.lastTimestamp > 2 ** 31) timestamp -= 2 ** 32;
      else if (this.lastTimestamp - timestamp > 2 ** 31) timestamp += 2 ** 32;
    }
    // Follow the stream's front, not a late packet's old timestamp.
    if (this.lastTimestamp === undefined || timestamp > this.lastTimestamp) this.lastTimestamp = timestamp;

    this.newestArrival = Math.max(this.newestArrival, record.timeMicros);
    if (this.lastReleased !== undefined && sequence <= this.lastReleased) {
      // Its place has gone: either a second copy of a released packet or one that came too late.
      this.tooLate++;
    } else {
      let at = this.held.length;
      while (at > 0 && this.held[at - 1]!.sequence > sequence) at--;
      if (this.held[at - 1]?.sequence === sequence) this.duplicates++;
      else this.held.splice(at, 0, { arrivalMicros: record.timeMicros, sequence, timestamp, bytes });
    }
    return this.release(this.newestArrival - this.windowMicros);
  }

  /** Everything still held, at the end of the track. */
  flush(): RtpPacket[] {
    return this.release(Infinity);
  }

  private release(arrivedBy: number): RtpPacket[] {
    let count = 0;
    while (count < this.held.length && this.held[count]!.arrivalMicros <= arrivedBy) count++;
    if (count === 0) return [];
    const out = this.held.splice(0, count);
    for (const packet of out) {
      if (this.lastReleased !== undefined) this.missing += packet.sequence - this.lastReleased - 1;
      this.lastReleased = packet.sequence;
    }
    this.released += out.length;
    return out;
  }
}

/**
 * When RTP timestamp zero of these packets happened on the relay's clock, in
 * microseconds. Every packet gives an estimate (its arrival minus its
 * timestamp); network delay only ever makes an estimate later, so a low
 * percentile is the one least disturbed by jitter.
 */
export const timestampZeroOnRelayClock = (packets: readonly Pick<RtpPacket, "arrivalMicros" | "timestamp">[], clockRate: number): number => {
  const estimates = packets.map((p) => p.arrivalMicros - (p.timestamp / clockRate) * 1e6).sort((a, b) => a - b);
  return estimates[Math.floor(estimates.length * 0.05)] ?? 0;
};

export type Placed = {
  /** When this packet's media happened on the relay's clock, microseconds since 1970. */
  timeMicros: number;
  /** The RTP timestamp to write in its place: the sender's, moved by whatever the gaps so far required. */
  rtpTimestamp: number;
};

/**
 * Places a track's packets (in sending order) on the relay's clock, and says
 * what to do about gaps.
 *
 * A track's media runs on its sender's RTP clock. `anchor` works out where
 * that clock's zero sits on the relay's clock from the track's first packets;
 * after that each packet's time is its RTP timestamp from that zero, so
 * frames keep the spacing the sender gave them however the network delivered
 * them.
 *
 * That holds while the sender's clock and the relay's agree. When they stop
 * agreeing by more than `toleranceMicros` for `patience` packets in a row,
 * the RTP clock is no longer telling the time: the sender stopped its clock
 * while it was paused, restarted its encoder, or jumped. The track is then
 * anchored again at that packet's arrival, and the RTP timestamps written out
 * are moved by the same amount, so the file has a gap (or loses an overlap)
 * exactly as long as the one on the relay's clock and time never runs
 * backwards. A sender that merely pauses and carries its clock on (a browser
 * does) needs none of this: its timestamps already have the gap in them.
 */
export class Retimer {
  private zeroMicros: number | undefined;
  /** Added to the sender's timestamps, in RTP ticks. */
  private shiftTicks = 0;
  private lastTimeMicros = -Infinity;
  private disagreeing = 0;
  /** How many times the track was anchored again after its start. */
  reanchored = 0;
  firstTimeMicros: number | undefined;

  private readonly clockRate: number;
  private readonly toleranceMicros: number;
  private readonly patience: number;

  constructor(clockRate: number, options: { toleranceMicros?: number; patience?: number } = {}) {
    this.clockRate = clockRate;
    this.toleranceMicros = options.toleranceMicros ?? 5_000_000;
    this.patience = options.patience ?? 25;
  }

  get anchored(): boolean {
    return this.zeroMicros !== undefined;
  }

  /** Sets the RTP clock's zero from the track's first packets. */
  anchor(first: readonly Pick<RtpPacket, "arrivalMicros" | "timestamp">[]) {
    this.zeroMicros = timestampZeroOnRelayClock(first, this.clockRate);
  }

  place(packet: Pick<RtpPacket, "arrivalMicros" | "timestamp">): Placed {
    if (this.zeroMicros === undefined) this.anchor([packet]);
    const ticks = packet.timestamp + this.shiftTicks;
    let timeMicros = this.zeroMicros! + (ticks / this.clockRate) * 1e6;
    if (Math.abs(packet.arrivalMicros - timeMicros) > this.toleranceMicros) this.disagreeing++;
    else this.disagreeing = 0;
    if (this.disagreeing >= this.patience) {
      // Anchor again here: this packet happened when it arrived, but never before the one before it.
      const wanted = Math.max(packet.arrivalMicros, this.lastTimeMicros + 1e6 / this.clockRate);
      const moveTicks = Math.round(((wanted - timeMicros) * this.clockRate) / 1e6);
      this.shiftTicks += moveTicks;
      timeMicros = this.zeroMicros! + ((packet.timestamp + this.shiftTicks) / this.clockRate) * 1e6;
      this.disagreeing = 0;
      this.reanchored++;
    }
    this.firstTimeMicros ??= timeMicros;
    this.lastTimeMicros = Math.max(this.lastTimeMicros, timeMicros);
    return { timeMicros, rtpTimestamp: ((packet.timestamp + this.shiftTicks) % 2 ** 32 + 2 ** 32) % 2 ** 32 };
  }

  get lastMicros(): number | undefined {
    return this.lastTimeMicros === -Infinity ? undefined : this.lastTimeMicros;
  }
}
