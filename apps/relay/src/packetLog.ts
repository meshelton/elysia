// The record of a night: every RTP packet of every track of a room, appended to
// a pcap file exactly as it came out of mediasoup, and uploaded as a new object
// every couple of seconds. Nothing is parsed at record time beyond the 12-byte
// RTP header (sequence number, to notice a gap and ask for a keyframe).
//
// Objects: raw/<room>/pcap/<run>/000001.pcap, 000002.pcap, ... Each is a
// complete pcap file. Killing the relay loses what was appended since the last
// upload began. Storage that is down does not lose pieces at once: they wait
// in memory and are tried again, oldest first, until `backlogLimitBytes` of
// them are waiting; then the oldest is given up.
import { relayKeys } from "@smash-clips/core";
import { fileHeader, RECORD_OVERHEAD, senderReport, writeRecord } from "./pcap.ts";

export type Upload = (key: string, body: Uint8Array) => Promise<void>;

/** Server time in microseconds since 1970, finer than Date.now(). */
export const nowMicros = (): number => Math.round((performance.timeOrigin + performance.now()) * 1000);

export const PACKET_LOG_INTERVAL_MS = 2000;

export class PacketLog {
  private buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
  private used = 0;
  private piece = 0;
  private waiting: { key: string; body: Buffer }[] = [];
  private waitingBytes = 0;
  private draining: Promise<void> | undefined;
  private closed = false;
  private timer: NodeJS.Timeout;
  /** Totals, for the measurements. */
  packets = 0;
  bytes = 0;
  uploadedPieces = 0;
  failedUploads = 0;

  private readonly room: string;
  private readonly run: string;
  private readonly upload: Upload;
  private readonly backlogLimitBytes: number;
  private readonly retryMs: number;

  constructor(room: string, run: string, upload: Upload, options: { intervalMs?: number; backlogLimitBytes?: number; retryMs?: number } = {}) {
    this.room = room;
    this.run = run;
    this.upload = upload;
    this.backlogLimitBytes = options.backlogLimitBytes ?? 256 * 1024 * 1024;
    this.retryMs = options.retryMs ?? 1000;
    this.startPiece();
    this.timer = setInterval(() => void this.flush(), options.intervalMs ?? PACKET_LOG_INTERVAL_MS);
  }

  private startPiece() {
    fileHeader().copy(this.buffer, 0);
    this.used = 24;
  }

  /** Appends one RTP or RTCP packet of the track that owns `port`. */
  append(port: number, packet: Uint8Array, timeMicros = nowMicros()) {
    if (this.closed) return;
    const needed = RECORD_OVERHEAD + packet.length;
    if (this.used + needed > this.buffer.length) {
      const bigger = Buffer.allocUnsafe(this.buffer.length * 2);
      this.buffer.copy(bigger, 0, 0, this.used);
      this.buffer = bigger;
    }
    this.used = writeRecord(this.buffer, this.used, timeMicros, port, packet);
    this.packets++;
    this.bytes += packet.length;
  }

  appendSenderReport(port: number, sr: Parameters<typeof senderReport>[0]) {
    this.append(port, senderReport(sr));
  }

  /** How many pieces are waiting to be uploaded. */
  get backlog(): number {
    return this.waiting.length;
  }

  /** Hands what has been appended to storage as the next piece. Pieces go up one at a time, in order. */
  flush(): Promise<void> {
    if (this.used > 24) {
      const body = Buffer.from(this.buffer.subarray(0, this.used));
      this.waiting.push({ key: relayKeys.packetLogPiece(this.room, this.run, ++this.piece), body });
      this.waitingBytes += body.length;
      this.startPiece();
      while (this.waitingBytes > this.backlogLimitBytes && this.waiting.length > 1) {
        const dropped = this.waiting.shift()!;
        this.waitingBytes -= dropped.body.length;
        this.failedUploads++;
        console.error(`packet log: storage has been failing too long; gave up on ${dropped.key}`);
      }
    }
    this.draining ??= this.drain().finally(() => (this.draining = undefined));
    return this.draining;
  }

  private async drain() {
    let failures = 0;
    while (this.waiting.length > 0) {
      const next = this.waiting[0]!;
      try {
        await this.upload(next.key, next.body);
        failures = 0;
        this.uploadedPieces++;
      } catch (error) {
        failures++;
        if (failures === 1) console.error(`packet log: upload of ${next.key} failed, trying again: ${error instanceof Error ? error.message : String(error)}`);
        // When closing, a few tries and then the piece is given up; otherwise keep trying.
        if (this.closed && failures >= 3) {
          this.failedUploads++;
        } else {
          await new Promise((r) => setTimeout(r, Math.min(10_000, this.retryMs * 2 ** Math.min(failures - 1, 4))));
          continue;
        }
      }
      // Remove it only now, and only if it is still the oldest (the limit may have dropped it meanwhile).
      if (this.waiting[0] === next) {
        this.waiting.shift();
        this.waitingBytes -= next.body.length;
      }
    }
  }

  /** The last piece is handed over and everything waiting is uploaded (or, storage being down, given up after three tries each). */
  async close() {
    if (!this.closed) {
      clearInterval(this.timer);
      void this.flush();
      this.closed = true;
    }
    while (this.waiting.length > 0 || this.draining) await (this.draining ?? this.flush());
  }
}

/**
 * Notices packets that never arrive. mediasoup asks the publisher to resend a
 * lost packet (NACK) and hands us the resent copy late, so a hole is only a
 * loss once it has stayed open for a while. `add` returns true when a keyframe
 * should be asked for: a hole older than `patienceMs` exists, and none was
 * reported in the last `quietMs`.
 */
export class GapWatcher {
  private highest: number | undefined;
  private holes = new Map<number, number>(); // extended sequence number -> when first missed
  private lastAsked = -Infinity;
  lost = 0;
  late = 0;

  private readonly patienceMs: number;
  private readonly quietMs: number;

  constructor(patienceMs = 400, quietMs = 1000) {
    this.patienceMs = patienceMs;
    this.quietMs = quietMs;
  }

  add(sequenceNumber: number, nowMs: number): boolean {
    if (this.highest === undefined) {
      this.highest = sequenceNumber;
      return false;
    }
    // Unwrap the 16-bit number next to the highest seen so far.
    let extended = (this.highest & ~0xffff) | sequenceNumber;
    if (extended - this.highest > 0x8000) extended -= 0x10000;
    else if (this.highest - extended > 0x8000) extended += 0x10000;

    if (extended > this.highest) {
      // A jump of thousands is a restarted stream, not thousands of holes.
      if (extended - this.highest < 1000) for (let s = this.highest + 1; s < extended; s++) this.holes.set(s, nowMs);
      this.highest = extended;
    } else if (this.holes.delete(extended)) {
      this.late++;
    }

    let overdue = false;
    for (const [hole, since] of this.holes) {
      if (nowMs - since < this.patienceMs) break; // insertion order is age order
      this.holes.delete(hole);
      this.lost++;
      overdue = true;
    }
    if (overdue && nowMs - this.lastAsked >= this.quietMs) {
      this.lastAsked = nowMs;
      return true;
    }
    return false;
  }
}
