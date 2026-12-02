import { describe, expect, it } from "vitest";
import { Id, relayKeys, type RelayTrackManifest } from "@smash-clips/core";
import { converterArguments, convertRun, type FileSink, firstFragmentSeconds, TrackConversion } from "../src/convert.ts";
import { finishRoom, readManifests, readRecorded, roomClosedOf } from "../src/finish.ts";
import { initOf, LiveIndexBook, withoutInit } from "../src/liveIndex.ts";
import { fileHeader, readRecords, RECORD_OVERHEAD, writeRecord } from "../src/pcap.ts";
import type { Storage } from "../src/s3.ts";

const ROOM = Id.make("99999999-9999-4999-8999-999999999999");
const RUN1 = "1796000000000";
const RUN2 = "1796000600000";
const id = (n: number) => Id.make(`${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`);

const manifest = (n: number, options: { run?: string; port?: number; ssrc?: number; audio?: boolean; ended?: boolean; endedAtMicros?: number; startedAtMs?: number } = {}): RelayTrackManifest => ({
  version: 1,
  track: {
    id: id(n),
    room: ROOM,
    peerId: "alice",
    ownerUserId: "alice",
    ownerName: "Alice",
    source: options.audio ? "mic" : "camera",
    origin: "device",
    label: "Alice",
    startedAtMs: options.startedAtMs ?? n,
    codec: options.audio ? { mimeType: "audio/opus", clockRate: 48000, channels: 2 } : { mimeType: "video/H264", clockRate: 90000 },
    simulcastLayers: 1,
    run: options.run ?? RUN1,
  },
  logPort: options.port ?? 5000 + 2 * n,
  logged: { payloadType: 101, ...(options.ssrc !== undefined ? { ssrc: options.ssrc } : {}) },
  ended: options.ended ?? true,
  ...(options.endedAtMicros !== undefined ? { endedAtMicros: options.endedAtMicros } : {}),
  packets: 0,
  lostPackets: 0,
  latePackets: 0,
});

const rtp = (sequence: number, timestamp: number, ssrc = 1): Buffer => {
  const b = Buffer.alloc(20);
  b[0] = 0x80;
  b[1] = 101;
  b.writeUInt16BE(sequence & 0xffff, 2);
  b.writeUInt32BE(timestamp >>> 0, 4);
  b.writeUInt32BE(ssrc, 8);
  return b;
};
const pcap = (records: { timeMicros: number; port: number; payload: Buffer }[]): Buffer => {
  const file = Buffer.alloc(24 + records.reduce((n, r) => n + RECORD_OVERHEAD + r.payload.length, 0));
  fileHeader().copy(file, 0);
  let at = 24;
  for (const r of records) at = writeRecord(file, at, r.timeMicros, r.port, r.payload);
  return file;
};

/** Storage in memory. */
const memory = (objects: Record<string, Buffer | string> = {}) => {
  const store = new Map<string, Buffer>(Object.entries(objects).map(([key, body]) => [key, Buffer.from(body)]));
  const gets: string[] = [];
  const storage: Storage = {
    put: async (key, body) => void store.set(key, Buffer.from(body)),
    get: async (key) => {
      gets.push(key);
      const body = store.get(key);
      if (!body) throw new Error(`no ${key}`);
      return body;
    },
    getIfThere: async (key) => store.get(key),
    list: async (prefix) => [...store.keys()].filter((key) => key.startsWith(prefix)).sort().map((key) => ({ key, size: store.get(key)!.length })),
    multipart: async () => {
      throw new Error("not used");
    },
  };
  return { store, storage, gets };
};

/** A sink that keeps the pcap stream it is given instead of running GStreamer. */
const collecting = (options: { firstFragmentSeconds?: number; fail?: string } = {}) => {
  const streams = new Map<string, Buffer[]>();
  const ended: string[] = [];
  const openSink = (m: RelayTrackManifest): FileSink => {
    streams.set(m.track.id, []);
    return {
      write: async (chunk) => void streams.get(m.track.id)!.push(chunk),
      end: async () => {
        ended.push(m.track.id);
        if (options.fail) return { failed: options.fail };
        return { bytes: Buffer.concat(streams.get(m.track.id)!).length, firstFragmentSeconds: options.firstFragmentSeconds ?? 0 };
      },
    };
  };
  const records = (trackId: string) => readRecords(Buffer.concat(streams.get(trackId) ?? []));
  return { openSink, streams, records, ended };
};

/** Fifty packets a second for `seconds`, from `fromMicros`, as audio would send them. */
const steady = (port: number, fromMicros: number, seconds: number, ssrc = 1, firstSequence = 0) =>
  Array.from({ length: seconds * 50 }, (_, n) => ({ timeMicros: fromMicros + n * 20_000, port, payload: rtp(firstSequence + n, n * 960, ssrc) }));

describe("one track's conversion", () => {
  it("writes a pcap stream of its packets in sending order, on its own port, timed by the sender's clock", async () => {
    const sink = collecting();
    const conversion = new TrackConversion(manifest(1, { audio: true }), sink.openSink);
    const packets = steady(5002, 1_000_000_000, 8);
    // Two packets swap places on the way, and one is late by 40 ms.
    [packets[10], packets[11]] = [packets[11]!, packets[10]!];
    packets[100] = { ...packets[100]!, timeMicros: packets[100]!.timeMicros + 40_000 };
    for (const record of packets) conversion.push(record);
    const outcome = await conversion.finish();
    const written = sink.records(id(1));
    expect(written).toHaveLength(400);
    expect(written.map((r) => r.payload.readUInt16BE(2))).toEqual(Array.from({ length: 400 }, (_, n) => n));
    expect(written.every((r) => r.port === 5002)).toBe(true);
    // Every packet 20 ms after the one before, whatever its arrival was.
    expect(written.slice(1).every((r, i) => Math.abs(r.timeMicros - written[i]!.timeMicros - 20_000) <= 1)).toBe(true);
    expect(written[0]!.timeMicros).toBe(1_000_000_000);
    expect(outcome).toMatchObject({ recorded: { file: relayKeys.file(ROOM, id(1)), mimeType: "audio/mp4", firstFrameAtMs: 1_000_000, lastFrameAtMs: 1_007_980 }, counts: { packets: 400, reordered: 1, missing: 0 } });
  });

  it("starts where its first whole frame is, when the file does not start at zero", async () => {
    const conversion = new TrackConversion(manifest(1), collecting({ firstFragmentSeconds: 1.5 }).openSink);
    for (const record of steady(5002, 2_000_000_000, 6)) conversion.push({ ...record, payload: rtp(record.payload.readUInt16BE(2), record.payload.readUInt16BE(2) * 1800) });
    const outcome = await conversion.finish();
    expect(outcome).toMatchObject({ recorded: { mimeType: "video/mp4", firstFrameAtMs: 2_001_500 } });
  });

  it("keeps a gap in the file where the sender's clock stood still", async () => {
    const sink = collecting();
    const conversion = new TrackConversion(manifest(1, { audio: true }), sink.openSink);
    const before = steady(5002, 1_000_000_000, 10);
    // A minute passes; the sender carries on with the very next timestamp and sequence number.
    const after = steady(5002, 1_070_000_000, 10).map((r, n) => ({ ...r, payload: rtp(500 + n, (500 + n) * 960) }));
    for (const record of [...before, ...after]) conversion.push(record);
    const outcome = await conversion.finish();
    const written = sink.records(id(1));
    const gaps = written.slice(1).map((r, i) => r.timeMicros - written[i]!.timeMicros).filter((d) => d > 1_000_000);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toBeGreaterThan(59_000_000);
    expect(gaps[0]).toBeLessThan(61_000_000);
    // The RTP timestamps written out have the same gap, since they are what the muxer follows.
    const stamps = written.map((r) => r.payload.readUInt32BE(4));
    const jump = stamps.slice(1).map((t, i) => t - stamps[i]!).find((d) => d > 48_000)!;
    expect(Math.abs(jump / 48_000 - gaps[0]! / 1e6)).toBeLessThan(0.001);
    expect(outcome).toMatchObject({ counts: { packets: 1000, reanchored: 1 } });
    expect("recorded" in outcome && outcome.recorded.lastFrameAtMs - outcome.recorded.firstFrameAtMs).toBeGreaterThan(79_000);
  });

  it("says why there is no file: nothing arrived, or the conversion failed", async () => {
    const silent = new TrackConversion(manifest(1), collecting().openSink);
    expect(await silent.finish()).toEqual({ unrecorded: "no media arrived" });
    const failing = new TrackConversion(manifest(2), collecting({ fail: "gst-launch-1.0 exited with 1: no" }).openSink);
    for (const record of steady(5004, 1, 1)) failing.push(record);
    expect(await failing.finish()).toMatchObject({ unrecorded: "conversion failed: gst-launch-1.0 exited with 1: no" });
    const throwing = new TrackConversion(manifest(3), () => ({ write: () => Promise.reject(new Error("pipe closed")), end: async () => ({ failed: "x" }) }));
    for (const record of steady(5006, 1, 1)) throwing.push(record);
    expect(await throwing.finish()).toMatchObject({ unrecorded: "conversion failed: pipe closed" });
  });

  it("names GStreamer's elements for picture and for sound", () => {
    const video = converterArguments(manifest(1, { port: 5010 })).join(" ");
    expect(video).toContain("pcapparse dst-port=5010 caps=application/x-rtp,media=video,clock-rate=90000,encoding-name=H264,payload=101 !");
    expect(video).toContain("rtph264depay ! h264parse config-interval=-1 ! video/x-h264,stream-format=avc3 ! h264timestamper ! isofmp4mux");
    expect(video.startsWith("-q fdsrc fd=0 !") && video.endsWith("! fdsink fd=1")).toBe(true);
    expect(converterArguments(manifest(1, { audio: true })).join(" ")).toContain("encoding-name=OPUS,payload=101 ! rtpjitterbuffer mode=none latency=0 ! rtpopusdepay ! opusparse ! isofmp4mux");
  });
});

describe("a run's packet log", () => {
  const piece = (run: string, n: number) => relayKeys.packetLogPiece(ROOM, run, n);

  it("is read piece by piece, in order, and split by track", async () => {
    const a = steady(5002, 1_000_000_000, 6, 11);
    const b = steady(5004, 1_002_000_000, 6, 22);
    const all = [...a, ...b].sort((x, y) => x.timeMicros - y.timeMicros);
    const { storage, gets } = memory({
      [piece(RUN1, 2)]: pcap(all.filter((r) => r.timeMicros >= 1_004_000_000)),
      [piece(RUN1, 1)]: pcap(all.filter((r) => r.timeMicros < 1_004_000_000)),
      [piece(RUN2, 1)]: pcap(steady(5002, 1_000_000_000, 1, 11)), // another run's: not ours to read
      [`raw/${ROOM}/pcap/${RUN1}/notes.txt`]: "not a piece",
    });
    const sink = collecting();
    const results = await convertRun(storage, ROOM, RUN1, [manifest(1, { audio: true, ssrc: 11 }), manifest(2, { audio: true, ssrc: 22 })], sink.openSink);
    expect(gets).toEqual([piece(RUN1, 1), piece(RUN1, 2)]);
    expect(sink.records(id(1))).toHaveLength(300);
    expect(sink.records(id(2))).toHaveLength(300);
    expect(results.map((r) => "recorded" in r.outcome && r.outcome.recorded.firstFrameAtMs).sort()).toEqual([1_000_000, 1_002_000]);
  });

  it("tells two tracks on one port apart by their SSRC, and skips sender reports", async () => {
    const sr = Buffer.alloc(28);
    sr[0] = 0x80;
    sr[1] = 200;
    const { storage } = memory({ [piece(RUN1, 1)]: pcap([...steady(5002, 1_000_000_000, 2, 11), { timeMicros: 1_001_000_000, port: 5002, payload: sr }, ...steady(5002, 1_010_000_000, 2, 22)]) });
    const sink = collecting();
    await convertRun(storage, ROOM, RUN1, [manifest(1, { audio: true, port: 5002, ssrc: 11 }), manifest(2, { audio: true, port: 5002, ssrc: 22 })], sink.openSink);
    expect(sink.records(id(1)).map((r) => r.payload.readUInt32BE(8))).toEqual(Array(100).fill(11));
    expect(sink.records(id(2)).map((r) => r.payload.readUInt32BE(8))).toEqual(Array(100).fill(22));
  });

  it("carries on over a piece that cannot be read: a gap, not a failure", async () => {
    const packets = steady(5002, 1_000_000_000, 30, 11);
    const { storage } = memory({ [piece(RUN1, 1)]: pcap(packets.slice(0, 500)), [piece(RUN1, 2)]: "placeholder", [piece(RUN1, 3)]: pcap(packets.slice(1000)) });
    const broken: Pick<Storage, "list" | "get"> = { list: storage.list, get: (key) => (key === piece(RUN1, 2) ? Promise.reject(new Error("gone")) : storage.get(key)) };
    const notes: string[] = [];
    const sink = collecting();
    const [result] = await convertRun(broken, ROOM, RUN1, [manifest(1, { audio: true, ssrc: 11 })], sink.openSink, (note) => notes.push(note));
    expect(sink.records(id(1))).toHaveLength(1000);
    expect(result!.outcome).toMatchObject({ recorded: { firstFrameAtMs: 1_000_000, lastFrameAtMs: 1_029_980 }, counts: { missing: 500 } });
    expect(notes.join(" ")).toContain("000002.pcap");
  }, 20_000);

  it("finishes a track that ended long before, without waiting for the end of the night", async () => {
    const early = steady(5002, 1_000_000_000, 2, 11);
    const late = steady(5004, 1_000_000_000, 40, 22);
    const { storage } = memory({ [piece(RUN1, 1)]: pcap([...early, ...late.slice(0, 1000)].sort((x, y) => x.timeMicros - y.timeMicros)), [piece(RUN1, 2)]: pcap(late.slice(1000)) });
    const sink = collecting();
    const order: string[] = [];
    const watching: Pick<Storage, "list" | "get"> = { list: storage.list, get: (key) => (order.push(`get ${key.slice(-11)}`), storage.get(key)) };
    const original = sink.openSink;
    const openSink = (m: RelayTrackManifest): FileSink => {
      const inner = original(m);
      return { write: inner.write, end: () => (order.push(`end ${m.logPort}`), inner.end()) };
    };
    const results = await convertRun(watching, ROOM, RUN1, [manifest(1, { audio: true, ssrc: 11, endedAtMicros: 1_002_000_000 }), manifest(2, { audio: true, ssrc: 22, ended: false })], openSink);
    // Its process was told to end while the second piece was still being fetched, not after it had been read.
    expect(order.indexOf("end 5002")).toBeGreaterThan(0);
    expect(order.at(-1)).toBe("end 5004");
    expect(sink.records(id(1))).toHaveLength(100);
    expect(results).toHaveLength(2);
  });

  it("reports a track whose packets never reached the log", async () => {
    const { storage } = memory({ [piece(RUN1, 1)]: pcap(steady(5002, 1_000_000_000, 1, 11)) });
    const results = await convertRun(storage, ROOM, RUN1, [manifest(1, { audio: true, ssrc: 11 }), manifest(2, { audio: true, ssrc: 22 })], collecting().openSink);
    expect(results.find((r) => r.manifest.track.id === id(2))!.outcome).toEqual({ unrecorded: "no media arrived" });
  });
});

describe("finishing a room from the bucket", () => {
  const night = () => {
    const first = manifest(1, { audio: true, run: RUN1, ssrc: 11, ended: false, startedAtMs: 1000 }); // its relay was killed: never marked ended
    const second = manifest(2, { audio: true, run: RUN2, ssrc: 22, port: 5002, startedAtMs: 700_000 }); // the same port, handed out again
    const silent = manifest(3, { audio: true, run: RUN2, ssrc: 33, startedAtMs: 800_000 });
    return memory({
      [relayKeys.manifest(ROOM, id(1))]: JSON.stringify(first),
      [relayKeys.manifest(ROOM, id(2))]: JSON.stringify(second),
      [relayKeys.manifest(ROOM, id(3))]: JSON.stringify(silent),
      [`${relayKeys.manifestPrefix(ROOM)}broken.json`]: "{ not json",
      [relayKeys.packetLogPiece(ROOM, RUN1, 1)]: pcap(steady(5002, 1_000_000_000, 8, 11)),
      [relayKeys.packetLogPiece(ROOM, RUN2, 1)]: pcap(steady(5002, 1_600_000_000, 8, 22)),
    });
  };
  const deps = (storage: Storage, sink = collecting(), run = "1796000900000") => ({ storage, openSink: sink.openSink, run, now: () => 5_000_000, note: () => {} });

  it("reads every run's manifests, oldest run first, and leaves out what cannot be read", async () => {
    const notes: string[] = [];
    const byRun = await readManifests(night().storage, ROOM, (note) => notes.push(note));
    expect([...byRun].map(([run, list]) => [run, list.map((m) => m.track.id)])).toEqual([
      [RUN1, [id(1)]],
      [RUN2, [id(2), id(3)]],
    ]);
    expect(notes.join(" ")).toContain("broken.json");
  });

  it("makes a night whose relay restarted into files from both runs, with the gap between them", async () => {
    const { storage, store } = night();
    const closed = await finishRoom(deps(storage), ROOM, 4_000_000);
    expect(closed).toMatchObject({ version: 1, id: `room:${ROOM}:closed`, run: "1796000900000", event: "room-closed", room: ROOM, closedAtMs: 4_000_000 });
    expect(closed.recorded.map((r) => [r.track.id, r.track.run, r.file, r.firstFrameAtMs, r.lastFrameAtMs])).toEqual([
      [id(1), RUN1, relayKeys.file(ROOM, id(1)), 1_000_000, 1_007_980],
      [id(2), RUN2, relayKeys.file(ROOM, id(2)), 1_600_000, 1_607_980],
    ]);
    expect(closed.unrecorded).toEqual([{ track: manifest(3, { audio: true, run: RUN2, ssrc: 33, startedAtMs: 800_000 }).track, reason: "no media arrived" }]);
    expect(JSON.parse(store.get(relayKeys.recorded(ROOM))!.toString())).toEqual(closed);
  });

  it("is safe to run again: a finished room is answered from its record, with the new sender's run", async () => {
    const { storage, gets } = night();
    const first = await finishRoom(deps(storage), ROOM, 4_000_000);
    gets.length = 0;
    const sink = collecting();
    const second = await finishRoom(deps(storage, sink, "1796000999999"), ROOM, 9_000_000);
    expect(second).toEqual({ ...first, run: "1796000999999" });
    expect(sink.ended).toEqual([]); // nothing was converted again
    expect(gets).toEqual([]);
  });

  it("starts over when it died part-way: no record means every track is made again", async () => {
    const { storage, store } = night();
    const dying = { ...storage, put: (key: string, body: Uint8Array | string) => (key === relayKeys.recorded(ROOM) ? Promise.reject(new Error("the relay died here")) : storage.put(key, body)) };
    await expect(finishRoom(deps(dying), ROOM, 4_000_000)).rejects.toThrow("died here");
    expect(store.has(relayKeys.recorded(ROOM))).toBe(false);
    const sink = collecting();
    const closed = await finishRoom(deps(storage, sink), ROOM, 4_500_000);
    expect(sink.ended.sort()).toEqual([id(1), id(2)]);
    expect(closed.recorded).toHaveLength(2);
    expect(closed.closedAtMs).toBe(4_500_000);
  });

  it("closes a room nobody published in with nothing recorded", async () => {
    const { storage, store } = memory();
    const closed = await finishRoom(deps(storage), ROOM, 1);
    expect([closed.recorded, closed.unrecorded]).toEqual([[], []]);
    expect(await readRecorded(storage, ROOM)).toEqual(closed);
    expect(store.size).toBe(1);
  });

  it("does not take something else at recorded.json for a finished room", async () => {
    expect(await readRecorded(memory({ [relayKeys.recorded(ROOM)]: "{}" }).storage, ROOM)).toBeUndefined();
    expect(await readRecorded(memory({ [relayKeys.recorded(ROOM)]: "nonsense" }).storage, ROOM)).toBeUndefined();
  });

  it("lists tracks in the order they started", () => {
    const outcome = { recorded: { file: "f", mimeType: "audio/mp4", firstFrameAtMs: 1, lastFrameAtMs: 2, bytes: 3 }, counts: { packets: 1, reordered: 0, duplicates: 0, tooLate: 0, missing: 0, reanchored: 0 } };
    const closed = roomClosedOf(ROOM, RUN1, 9, [
      { manifest: manifest(2, { startedAtMs: 50 }), outcome },
      { manifest: manifest(1, { startedAtMs: 10 }), outcome },
      { manifest: manifest(3, { startedAtMs: 30 }), outcome: { unrecorded: "no media arrived" } },
    ]);
    expect(closed.recorded.map((r) => r.track.id)).toEqual([id(1), id(2)]);
    expect(closed.recorded[0]).toEqual({ track: manifest(1, { startedAtMs: 10 }).track, file: "f", mimeType: "audio/mp4", firstFrameAtMs: 1, lastFrameAtMs: 2, bytes: 3 });
    expect(closed.unrecorded.map((u) => u.track.id)).toEqual([id(3)]);
  });
});

describe("fragmented MP4, as far as the relay reads it", () => {
  const box = (type: string, ...content: Buffer[]): Buffer => {
    const body = Buffer.concat(content);
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + body.length, 0);
    header.write(type, 4, "latin1");
    return Buffer.concat([header, body]);
  };
  const mdhd = (timescale: number) => {
    const b = Buffer.alloc(24); // version 0: flags, created, modified, timescale, duration
    b.writeUInt32BE(timescale, 12);
    return box("mdhd", b);
  };
  const tfdt = (time: number) => {
    const b = Buffer.alloc(12);
    b[0] = 1;
    b.writeBigUInt64BE(BigInt(time), 4);
    return box("tfdt", b);
  };
  const init = Buffer.concat([box("ftyp", Buffer.alloc(16)), box("moov", box("trak", box("mdia", mdhd(90000))))]);
  const fragment = (time: number) => Buffer.concat([box("moof", box("mfhd", Buffer.alloc(8)), box("traf", box("tfhd", Buffer.alloc(8)), tfdt(time))), box("mdat", Buffer.alloc(100))]);

  it("finds when the first fragment starts", () => {
    expect(firstFragmentSeconds(Buffer.concat([init, fragment(0), fragment(180000)]))).toBe(0);
    expect(firstFragmentSeconds(Buffer.concat([init, fragment(135000)]))).toBe(1.5);
    expect(firstFragmentSeconds(init)).toBeUndefined();
    expect(firstFragmentSeconds(Buffer.alloc(0))).toBeUndefined();
    // Cut off in the middle of the first fragment's data: the time is still there.
    expect(firstFragmentSeconds(Buffer.concat([init, fragment(90000)]).subarray(0, init.length + 80))).toBe(1);
  });

  it("splits a piece into its init boxes and its fragment", () => {
    const piece = Buffer.concat([init, fragment(0)]);
    expect(initOf(piece).equals(init)).toBe(true);
    expect(withoutInit(piece).equals(fragment(0))).toBe(true);
    expect(initOf(fragment(0)).length).toBe(0);
  });
});

describe("a track's live index", () => {
  it("files the recorder's file n as object n + 1, after the part's init piece", () => {
    const book = new LiveIndexBook(ROOM, id(1), "video");
    expect(book.initKey(1)).toBe(`live/${ROOM}/${id(1)}/1/00000.m4s`);
    expect(book.pieceKey(1, 0)).toBe(`live/${ROOM}/${id(1)}/1/00001.m4s`);
    book.addInit(1, 700);
    book.add({ part: 1, n: 0, pts: 10e9, duration: 2e9, bytes: 5000 });
    book.add({ part: 1, n: 1, pts: 12e9, duration: 2e9, bytes: 6000 });
    expect(book.dirty).toBe(true);
    expect(book.index()).toEqual({
      version: 1,
      track: id(1),
      kind: "video",
      pieces: [
        { key: `live/${ROOM}/${id(1)}/1/00000.m4s`, init: true, pts: null, duration: 0, bytes: 700 },
        { key: `live/${ROOM}/${id(1)}/1/00001.m4s`, init: false, pts: 10e9, duration: 2e9, bytes: 5000 },
        { key: `live/${ROOM}/${id(1)}/1/00002.m4s`, init: false, pts: 12e9, duration: 2e9, bytes: 6000 },
      ],
    });
  });

  it("keeps pieces oldest first across parts, whatever order they were reported in, and none twice", () => {
    const book = new LiveIndexBook(ROOM, id(1), "audio");
    book.addInit(2, 600);
    book.add({ part: 2, n: 0, pts: 30e9, duration: 2e9, bytes: 1 });
    book.addInit(1, 600);
    book.add({ part: 1, n: 1, pts: 12e9, duration: 2e9, bytes: 1 });
    book.add({ part: 1, n: 0, pts: 10e9, duration: 2e9, bytes: 1 });
    book.add({ part: 1, n: 0, pts: 10e9, duration: 2e9, bytes: 1 });
    book.add({ part: 2, n: 1, pts: null, duration: 0, bytes: 1 }); // a file whose time is unknown is not listed
    expect(book.index().pieces.map((p) => p.key.split("/").slice(-2).join("/"))).toEqual(["1/00000.m4s", "1/00001.m4s", "1/00002.m4s", "2/00000.m4s", "2/00001.m4s"]);
    expect(book.length).toBe(5);
  });
});
