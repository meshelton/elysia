// The safety net: every RTP packet of every track of a room, appended to a pcap
// file exactly as it came out of mediasoup, and uploaded as a new object every
// couple of seconds. Nothing is parsed at record time beyond the 12-byte RTP
// header (sequence number, to notice a gap and ask for a keyframe).
//
// Objects: <prefix>/pcap/000001.pcap, 000002.pcap, ... Each is a complete pcap
// file. Killing the relay loses what was appended since the last upload began.
import { fileHeader, RECORD_OVERHEAD, senderReport, writeRecord } from "./pcap.ts";

export type Upload = (key: string, body: Uint8Array) => Promise<void>;

/** Server time in microseconds since 1970, finer than Date.now(). */
export const nowMicros = (): number => Math.round((performance.timeOrigin + performance.now()) * 1000);

export class PacketLog {
  private buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
  private used = 0;
  private piece = 0;
  private uploading: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout;
  /** Totals, for the measurements. */
  packets = 0;
  bytes = 0;
  failedUploads = 0;

  private readonly prefix: string;
  private readonly upload: Upload;

  constructor(prefix: string, upload: Upload, intervalMs: number) {
    this.prefix = prefix;
    this.upload = upload;
    this.startPiece();
    this.timer = setInterval(() => this.flush(), intervalMs);
  }

  private startPiece() {
    fileHeader().copy(this.buffer, 0);
    this.used = 24;
  }

  /** Appends one RTP or RTCP packet of the track that owns `port`. */
  append(port: number, packet: Uint8Array, timeMicros = nowMicros()) {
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

  /** Hands what has been appended to storage as the next piece. Pieces go up one at a time, in order. */
  flush(): Promise<void> {
    if (this.used <= 24) return this.uploading;
    const body = Buffer.from(this.buffer.subarray(0, this.used));
    const key = `${this.prefix}/pcap/${String(++this.piece).padStart(6, "0")}.pcap`;
    this.startPiece();
    this.uploading = this.uploading.then(async () => {
      // A spike's retry: three tries, then the piece is dropped and counted.
      // A real relay would spool pieces to disk and keep trying.
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          return await this.upload(key, body);
        } catch (error) {
          if (attempt === 3) {
            this.failedUploads++;
            console.error(`packet log: gave up on ${key}:`, error);
          } else await new Promise((r) => setTimeout(r, 500 * attempt));
        }
      }
    });
    return this.uploading;
  }

  async close() {
    clearInterval(this.timer);
    await this.flush();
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
