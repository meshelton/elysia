import { describe, expect, it } from "vitest";
import { GapWatcher, PacketLog } from "../src/packetLog.ts";
import { PacketOrderer, Retimer, senderReports, timestampZeroOnRelayClock } from "../src/packets.ts";
import { fileHeader, isRtcp, type PcapRecord, readRecords, RECORD_OVERHEAD, senderReport, withoutHeaderExtension, writeRecord } from "../src/pcap.ts";

const rtp = (sequence: number, timestamp: number, size = 20): Buffer => {
  const b = Buffer.alloc(size);
  b[0] = 0x80;
  b[1] = 105;
  b.writeUInt16BE(sequence & 0xffff, 2);
  b.writeUInt32BE(timestamp >>> 0, 4);
  return b;
};
const record = (timeMicros: number, payload: Buffer, port = 5002): PcapRecord => ({ timeMicros, port, payload });

describe("pcap", () => {
  it("round-trips records, and a file cut mid-record keeps the whole ones", () => {
    const file = Buffer.alloc(24 + 2 * (RECORD_OVERHEAD + 20));
    fileHeader().copy(file, 0);
    let at = writeRecord(file, 24, 1_796_188_128_587_361, 5002, rtp(7, 1000));
    at = writeRecord(file, at, 1_796_188_128_600_000, 5004, rtp(8, 2000));
    expect(at).toBe(file.length);
    const read = readRecords(file);
    expect(read.map((r) => [r.timeMicros, r.port, r.payload.readUInt16BE(2)])).toEqual([
      [1_796_188_128_587_361, 5002, 7],
      [1_796_188_128_600_000, 5004, 8],
    ]);
    expect(readRecords(file.subarray(0, file.length - 5))).toHaveLength(1);
  });

  it("writes sender reports that read back, and tells RTCP from RTP", () => {
    const sr = senderReport({ ssrc: 42, ntpSec: 2208988800 + 100, ntpFrac: 2 ** 31, rtpTs: 90000, packetCount: 1, octetCount: 2 });
    expect(isRtcp(sr)).toBe(true);
    expect(isRtcp(rtp(1, 1))).toBe(false);
    expect(senderReports([record(5, sr)])).toEqual([{ arrivalMicros: 5, ssrc: 42, ntpMicros: 100_500_000, rtpTimestamp: 90000 }]);
  });
});

describe("an RTP packet's header extension", () => {
  it("is cut out, leaving the header and the payload as they were", () => {
    const header = rtp(7, 9000, 12);
    header[0] = 0x90; // X set
    const extension = Buffer.from([0xbe, 0xde, 0x00, 0x02, 1, 2, 3, 4, 5, 6, 7, 8]); // two words
    const payload = Buffer.from([0xaa, 0xbb, 0xcc]);
    const out = withoutHeaderExtension(Buffer.concat([header, extension, payload]));
    expect(out[0]).toBe(0x80);
    expect(out.subarray(1, 12).equals(header.subarray(1))).toBe(true);
    expect(out.subarray(12).equals(payload)).toBe(true);
  });
  it("leaves a packet without one, and one it cannot read, alone", () => {
    const plain = rtp(1, 1);
    expect(withoutHeaderExtension(plain)).toBe(plain);
    const cut = Buffer.concat([rtp(1, 1, 12), Buffer.from([0xbe, 0xde, 0x00, 0x09])]);
    cut[0] = 0x90;
    expect(withoutHeaderExtension(cut)).toBe(cut);
  });
  it("steps over contributing sources", () => {
    const packet = Buffer.concat([rtp(1, 1, 12), Buffer.alloc(8, 5), Buffer.from([0xbe, 0xde, 0x00, 0x00]), Buffer.from([9])]);
    packet[0] = 0x92; // X, two CSRCs
    const out = withoutHeaderExtension(packet);
    expect(out.length).toBe(21);
    expect(out[0]).toBe(0x82);
    expect(out[20]).toBe(9);
  });
});

describe("the packet log", () => {
  const settle = () => new Promise((r) => setTimeout(r, 5));

  it("names its pieces by run and number, each a whole pcap file", async () => {
    const put: [string, number][] = [];
    const log = new PacketLog("room", "1796000000000", async (key, body) => void put.push([key, readRecords(Buffer.from(body)).length]), { intervalMs: 60_000 });
    log.append(5002, rtp(1, 1), 10);
    log.append(5004, rtp(2, 1), 11);
    await log.flush();
    await log.flush(); // nothing new: no empty piece
    log.append(5002, rtp(3, 1), 12);
    await log.close();
    expect(put).toEqual([
      ["raw/room/pcap/1796000000000/000001.pcap", 2],
      ["raw/room/pcap/1796000000000/000002.pcap", 1],
    ]);
    expect(log.packets).toBe(3);
    log.append(5002, rtp(4, 1), 13); // after the close: ignored
    expect(log.packets).toBe(3);
  });

  it("keeps a piece that storage refused and sends it again, in order", async () => {
    const put: string[] = [];
    let failing = true;
    const log = new PacketLog("room", "1796000000000", async (key) => {
      if (failing) throw new Error("storage is down");
      put.push(key);
    }, { intervalMs: 60_000, retryMs: 2 });
    log.append(5002, rtp(1, 1), 10);
    void log.flush();
    log.append(5002, rtp(2, 1), 11);
    void log.flush();
    await settle();
    expect(put).toEqual([]);
    expect(log.backlog).toBe(2);
    failing = false;
    await log.close();
    expect(put.map((k) => k.slice(-11))).toEqual(["000001.pcap", "000002.pcap"]);
    expect(log.failedUploads).toBe(0);
  });

  it("gives up the oldest pieces once too much is waiting, and on close after three tries", async () => {
    const log = new PacketLog("room", "1796000000000", async () => Promise.reject(new Error("down")), { intervalMs: 60_000, retryMs: 1, backlogLimitBytes: 150 });
    for (let n = 1; n <= 3; n++) {
      log.append(5002, rtp(n, 1), n);
      void log.flush();
    }
    expect(log.backlog).toBe(1);
    expect(log.failedUploads).toBe(2);
    await log.close();
    expect(log.backlog).toBe(0);
    expect(log.failedUploads).toBe(3);
  });
});

describe("GapWatcher", () => {
  it("asks for a keyframe only when a hole stays open, and not too often", () => {
    const watcher = new GapWatcher(400, 1000);
    expect(watcher.add(1, 0)).toBe(false);
    expect(watcher.add(3, 10)).toBe(false); // 2 is missing, but may still come
    expect(watcher.add(2, 50)).toBe(false); // it came: resent after a NACK
    expect(watcher.late).toBe(1);
    expect(watcher.add(6, 100)).toBe(false); // 4 and 5 missing
    expect(watcher.add(7, 300)).toBe(false);
    expect(watcher.add(8, 600)).toBe(true); // 500 ms later they are lost
    expect(watcher.lost).toBe(2);
    expect(watcher.add(10, 700)).toBe(false);
    expect(watcher.add(11, 1200)).toBe(false); // lost again, but asked 600 ms ago
    expect(watcher.add(13, 1300)).toBe(false);
    expect(watcher.add(14, 1800)).toBe(true);
  });

  it("survives the sequence number wrapping", () => {
    const watcher = new GapWatcher(400, 1000);
    for (const [i, n] of [65534, 65535, 0, 1].entries()) expect(watcher.add(n, i)).toBe(false);
    expect(watcher.lost).toBe(0);
  });
});

describe("putting a stream of packets back in order", () => {
  const run = (orderer: PacketOrderer, records: PcapRecord[]) => [...records.flatMap((r) => orderer.push(r)), ...orderer.flush()];

  it("moves a late packet to its place, drops a duplicate, counts a hole", () => {
    const orderer = new PacketOrderer(1_000_000);
    const out = run(orderer, [0, 1, 3, 4, 2, 4, 6].map((n, i) => record(i * 1000, rtp(n, n * 3000))));
    expect(out.map((p) => p.sequence)).toEqual([0, 1, 2, 3, 4, 6]);
    expect({ reordered: orderer.reordered, duplicates: orderer.duplicates, missing: orderer.missing, tooLate: orderer.tooLate }).toEqual({ reordered: 1, duplicates: 1, missing: 1, tooLate: 0 });
  });

  it("holds packets only for its window, and releases them as later ones arrive", () => {
    const orderer = new PacketOrderer(100_000);
    expect(orderer.push(record(0, rtp(1, 0)))).toEqual([]);
    expect(orderer.push(record(50_000, rtp(3, 0)))).toEqual([]);
    // 120 ms in: packet 1 has waited its window; 3 has not, and 2 can still come.
    expect(orderer.push(record(120_000, rtp(4, 0))).map((p) => p.sequence)).toEqual([1]);
    expect(orderer.push(record(130_000, rtp(2, 0))).map((p) => p.sequence)).toEqual([]);
    // 2 arrived at 130 ms, so everything behind it waits for it: order is kept even though 3 is older.
    expect(orderer.push(record(200_000, rtp(5, 0))).map((p) => p.sequence)).toEqual([]);
    expect(orderer.push(record(240_000, rtp(6, 0))).map((p) => p.sequence)).toEqual([2, 3, 4]);
    expect(orderer.flush().map((p) => p.sequence)).toEqual([5, 6]);
    expect(orderer.missing).toBe(0);
  });

  it("drops a packet that comes after its place was released", () => {
    const orderer = new PacketOrderer(100_000);
    orderer.push(record(0, rtp(1, 0)));
    orderer.push(record(10_000, rtp(3, 0)));
    expect(orderer.push(record(500_000, rtp(4, 0))).map((p) => p.sequence)).toEqual([1, 3]);
    expect(orderer.push(record(510_000, rtp(2, 0)))).toEqual([]);
    expect(orderer.tooLate).toBe(1);
    expect(orderer.flush().map((p) => p.sequence)).toEqual([4]);
    expect(orderer.missing).toBe(1);
  });

  it("unwraps sequence numbers and timestamps past their limits", () => {
    const out = run(new PacketOrderer(), [65534, 65535, 0, 1].map((n, i) => record(i, rtp(n, 2 ** 32 - 6000 + i * 3000))));
    expect(out.map((p) => p.sequence)).toEqual([65534, 65535, 65536, 65537]);
    expect(out.map((p) => p.timestamp - out[0]!.timestamp)).toEqual([0, 3000, 6000, 9000]);
  });

  it("is not thrown by a late packet's old timestamp near a wrap", () => {
    const orderer = new PacketOrderer();
    const out = run(orderer, [record(0, rtp(10, 2 ** 32 - 100)), record(1, rtp(12, 200)), record(2, rtp(11, 2 ** 32 - 50)), record(3, rtp(13, 300))]);
    expect(out.map((p) => p.timestamp - out[0]!.timestamp)).toEqual([0, 50, 300, 400]);
  });
});

describe("placing a track on the relay's clock", () => {
  it("places RTP time by the least delayed packets", () => {
    // 50 packets a second; each delayed 10 ms, a few delayed much more.
    const packets = Array.from({ length: 200 }, (_, n) => ({ arrivalMicros: 1_000_000 + n * 20_000 + 10_000 + (n % 7 === 0 ? 80_000 : 0), timestamp: n * 960 }));
    expect(timestampZeroOnRelayClock(packets, 48000)).toBe(1_010_000);
  });

  it("gives frames the spacing of the sender's clock, whatever the network did", () => {
    const retimer = new Retimer(90000);
    const packets = [0, 1, 2, 3].map((n) => ({ arrivalMicros: 5_000_000 + n * 33_333 + (n === 2 ? 40_000 : 0), timestamp: 1000 + n * 3000 }));
    retimer.anchor(packets);
    const placed = packets.map((p) => retimer.place(p));
    expect(placed.map((p) => Math.round(p.timeMicros - placed[0]!.timeMicros))).toEqual([0, 33_333, 66_667, 100_000]);
    expect(placed.map((p) => p.rtpTimestamp)).toEqual([1000, 4000, 7000, 10000]);
    expect(retimer.firstTimeMicros).toBe(placed[0]!.timeMicros);
    expect(retimer.reanchored).toBe(0);
  });

  it("leaves a pause alone when the sender's clock ran on through it", () => {
    // A browser's paused camera: ten minutes without packets, and the timestamps have the ten minutes in them.
    const retimer = new Retimer(90000);
    const before = { arrivalMicros: 1_000_000, timestamp: 0 };
    const after = { arrivalMicros: 601_000_000, timestamp: 600 * 90000 };
    retimer.anchor([before]);
    retimer.place(before);
    const placed = retimer.place(after);
    expect(placed.timeMicros).toBe(601_000_000);
    expect(placed.rtpTimestamp).toBe(600 * 90000);
    expect(retimer.reanchored).toBe(0);
  });

  it("opens a gap when the sender's clock stood still while time passed", () => {
    // The sender stopped for a minute and carried on with the next timestamp as if nothing happened.
    const retimer = new Retimer(48000, { patience: 3 });
    const at = (n: number, lateMicros = 0) => ({ arrivalMicros: 10_000_000 + n * 20_000 + lateMicros, timestamp: n * 960 });
    retimer.anchor([at(0)]);
    for (let n = 0; n < 5; n++) retimer.place(at(n));
    const resumed = [5, 6, 7, 8].map((n) => retimer.place(at(n, 60_000_000)));
    // The first two after the stop are still believed (it could be a late burst); the third settles it.
    expect(Math.round(resumed[1]!.timeMicros)).toBe(10_000_000 + 6 * 20_000);
    expect(Math.round(resumed[2]!.timeMicros)).toBe(10_000_000 + 7 * 20_000 + 60_000_000);
    expect(Math.round(resumed[3]!.timeMicros - resumed[2]!.timeMicros)).toBe(20_000);
    // The timestamps written out moved by the same minute, so the file has the gap too.
    expect(resumed[2]!.rtpTimestamp).toBe(7 * 960 + 60 * 48000);
    expect(retimer.reanchored).toBe(1);
  });

  it("never lets time run backwards when the sender's clock jumped ahead", () => {
    const retimer = new Retimer(90000, { patience: 2 });
    retimer.anchor([{ arrivalMicros: 1_000_000, timestamp: 0 }]);
    retimer.place({ arrivalMicros: 1_000_000, timestamp: 0 });
    // The encoder restarted with timestamps an hour ahead.
    const jumped = [1, 2, 3].map((n) => retimer.place({ arrivalMicros: 1_000_000 + n * 33_333, timestamp: 3600 * 90000 + n * 3000 }));
    expect(jumped[0]!.timeMicros).toBeGreaterThan(3600e6); // believed for one packet
    expect(jumped[1]!.timeMicros).toBeGreaterThan(jumped[0]!.timeMicros); // put back, but not before what was already placed
    expect(jumped[2]!.timeMicros - jumped[1]!.timeMicros).toBeCloseTo(33_333, 0);
    expect(retimer.reanchored).toBe(1);
  });

  it("ignores a short burst of late packets", () => {
    const retimer = new Retimer(90000, { patience: 5 });
    retimer.anchor([{ arrivalMicros: 0, timestamp: 0 }]);
    for (let n = 0; n < 4; n++) retimer.place({ arrivalMicros: n * 33_333 + 9_000_000, timestamp: n * 3000 });
    retimer.place({ arrivalMicros: 4 * 33_333, timestamp: 4 * 3000 });
    expect(retimer.reanchored).toBe(0);
  });

  it("writes timestamps that wrap at 32 bits", () => {
    const retimer = new Retimer(90000);
    retimer.anchor([{ arrivalMicros: 0, timestamp: 2 ** 32 - 3000 }]);
    expect(retimer.place({ arrivalMicros: 0, timestamp: 2 ** 32 - 3000 }).rtpTimestamp).toBe(2 ** 32 - 3000);
    expect(retimer.place({ arrivalMicros: 33_333, timestamp: 2 ** 32 }).rtpTimestamp).toBe(0);
  });
});
