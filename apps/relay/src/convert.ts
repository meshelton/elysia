// Turns a room's packet log into one fragmented-MP4 file per track when the
// night is closed, from what is in the bucket alone, so that it also works for
// a room whose relay has restarted since.
//
// It streams. The pieces of a run are read one at a time, in order; each
// track's packets are put back in sending order within a two-second window
// and placed on the relay's clock (src/packets.ts), written as a pcap stream
// into a `gst-launch-1.0` of the track's own, whose output goes to the bucket
// as a multipart upload while it is produced, with an index of its fragments
// put in front at the end (src/sidx.ts) so that the file can be seeked over
// HTTP. Nothing is held but the piece being read, each track's window and two
// parts of each upload (the first, which goes up last, and the current one). GStreamer does
// the media work: `pcapparse` reads our stream, `rtph264depay`/`rtpopusdepay`
// take the media out of RTP, `isofmp4mux` writes the file.
//
// It is safe to run again. Every file appears whole or not at all (the
// multipart upload completes or does not), and a second run writes the same
// keys again.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  parsePacketLogKey,
  RELAY_AUDIO_MIME,
  RELAY_VIDEO_MIME,
  mediaOfSource,
  relayKeys,
  type RelayRecordedTrack,
  type RelayTrackManifest,
  type RelayUnrecordedTrack,
} from "@smash-clips/core";
import { opusFillers } from "./opus.ts";
import { PacketOrderer, Retimer, type RtpPacket } from "./packets.ts";
import { fileHeader, isRtcp, readRecords, RECORD_OVERHEAD, withoutHeaderExtension, writeRecord } from "./pcap.ts";
import type { MultipartUpload, Storage } from "./s3.ts";
import { FragmentIndexer } from "./sidx.ts";

/** How much of a track is looked at before its clock is placed on the relay's. */
const ANCHOR_SPAN_MICROS = 5_000_000;
/** The size of one part of an upload. S3 wants at least 5 MiB for every part but the last. */
const PART_BYTES = 8 * 1024 * 1024;

/** The arguments of the `gst-launch-1.0` that turns one track's pcap stream (stdin) into its file (stdout). */
export const converterArguments = (manifest: Pick<RelayTrackManifest, "logPort" | "logged" | "track">): string[] => {
  const video = mediaOfSource(manifest.track.source) === "video";
  const caps = video
    ? `application/x-rtp,media=video,clock-rate=${manifest.track.codec.clockRate},encoding-name=H264,payload=${manifest.logged.payloadType}`
    : `application/x-rtp,media=audio,clock-rate=${manifest.track.codec.clockRate},encoding-name=OPUS,payload=${manifest.logged.payloadType}`;
  // avc3 keeps the H.264 parameter sets in the stream, so a camera that changes
  // resolution part-way (browsers do, and simulcast starts small) stays one file.
  const depay = video ? "rtph264depay ! h264parse config-interval=-1 ! video/x-h264,stream-format=avc3 ! h264timestamper" : "rtpopusdepay ! opusparse";
  // The jitter buffer is here for one thing: it gives each buffer its time.
  // Without it the muxer refuses the stream. The packets already arrive in
  // order, so it holds nothing.
  //
  // mode=synced: a buffer's time is the RTP timestamp's distance from the
  // track's first packet, and after a jump in the RTP timestamps it is taken
  // afresh from the packet's time in the pcap stream, which is the time the
  // `Retimer` placed it at. mode=none (what this was until D45) never looks at
  // the pcap's time again after the first packet, and when the RTP timestamps
  // jump (a microphone unmuted or a camera switched back on after more than a
  // few seconds, or media that stalled) it starts the track's time over from
  // near its beginning: everything after the first long pause was written on
  // top of the start of the file. Seen in a joined run: a night of 39 s with a
  // 25 s stall came out as files of 7 s.
  const pipeline = `fdsrc fd=0 ! pcapparse dst-port=${manifest.logPort} caps=${caps} ! rtpjitterbuffer mode=synced latency=0 ! ${depay} ! isofmp4mux fragment-duration=2000000000 ! fdsink fd=1`;
  return ["-q", ...pipeline.split(" ")];
};

/**
 * When the first fragment of a fragmented MP4 starts, in seconds on the file's
 * own timeline, read from the start of the file (the init boxes and the first
 * `moof`). Undefined when there is no fragment in these bytes. A file whose
 * first frames were lost does not start at zero.
 */
export const firstFragmentSeconds = (start: Buffer): number | undefined => {
  let timescale: number | undefined;
  let decodeTime: number | undefined;
  const walk = (from: number, to: number) => {
    let at = from;
    while (at + 8 <= to && decodeTime === undefined) {
      const size = start.readUInt32BE(at);
      const type = start.toString("latin1", at + 4, at + 8);
      if (size < 8) return;
      const end = Math.min(at + size, to);
      if (["moov", "trak", "mdia", "moof", "traf"].includes(type)) walk(at + 8, end);
      // mdhd: version and flags, then two times (4 or 8 bytes each), then the timescale.
      else if (type === "mdhd" && timescale === undefined) {
        const offset = at + (start[at + 8] === 1 ? 28 : 20);
        if (offset + 4 <= end) timescale = start.readUInt32BE(offset);
      } else if (type === "tfdt") {
        if (start[at + 8] === 1 && at + 20 <= end) decodeTime = Number(start.readBigUInt64BE(at + 12));
        else if (at + 16 <= end) decodeTime = start.readUInt32BE(at + 12);
      }
      at += size;
    }
  };
  walk(0, start.length);
  return timescale && decodeTime !== undefined ? decodeTime / timescale : undefined;
};

export type TrackOutcome =
  | { readonly recorded: Omit<RelayRecordedTrack, "track">; readonly counts: ConversionCounts }
  | { readonly unrecorded: string; readonly counts?: ConversionCounts };

export type ConversionCounts = { packets: number; reordered: number; duplicates: number; tooLate: number; missing: number; reanchored: number; filled: number };

/** Where a conversion's file goes: the real one starts GStreamer and an upload; a test collects the pcap stream. */
export type FileSink = {
  /** Takes more of the pcap stream. Resolves when it has been taken (so the caller is held back). */
  write: (pcap: Buffer) => Promise<void>;
  /** The stream is over. Resolves with the finished file's size and its start, or why there is none. */
  end: () => Promise<{ bytes: number; firstFragmentSeconds: number | undefined } | { failed: string }>;
};

/**
 * One track's conversion: packets of the log in, ordered and placed pcap
 * records out. Plain apart from the sink it writes to.
 */
export class TrackConversion {
  private readonly orderer = new PacketOrderer();
  private readonly retimer: Retimer;
  /** Packets waiting for the clock to be placed. */
  private early: RtpPacket[] | undefined = [];
  private out: Buffer[] = [];
  private outBytes = 0;
  private sink: FileSink | undefined;
  private packets = 0;
  private failed: string | undefined;
  private lastArrivalMicros = 0;
  /** The sequence number the next packet is written with: the first packet's own, then one more each time. */
  private nextSequence: number | undefined;
  /** The packet written last, as it came (sound only): a lost packet after it is filled in (src/opus.ts). */
  private lastWritten: RtpPacket | undefined;
  /** Lost sound packets whose place was filled with a lost frame. */
  private filled = 0;
  private readonly sound: boolean;

  readonly manifest: RelayTrackManifest;
  private readonly openSink: (manifest: RelayTrackManifest) => FileSink;

  constructor(manifest: RelayTrackManifest, openSink: (manifest: RelayTrackManifest) => FileSink) {
    this.manifest = manifest;
    this.openSink = openSink;
    this.retimer = new Retimer(manifest.track.codec.clockRate);
    this.sound = mediaOfSource(manifest.track.source) === "audio";
  }

  /** Whether a record of the log on this track's port is this track's (a restarted relay hands the same ports out again). */
  owns(payload: Buffer): boolean {
    return this.manifest.logged.ssrc === undefined || (payload.length >= 12 && payload.readUInt32BE(8) === this.manifest.logged.ssrc);
  }

  /** The arrival time of the newest packet taken. */
  get seenUntilMicros(): number {
    return this.lastArrivalMicros;
  }

  push(record: { timeMicros: number; payload: Buffer }) {
    this.lastArrivalMicros = Math.max(this.lastArrivalMicros, record.timeMicros);
    this.take(this.orderer.push(record));
  }

  private take(packets: RtpPacket[]) {
    if (packets.length === 0) return;
    if (this.early) {
      this.early.push(...packets);
      if (this.early.at(-1)!.arrivalMicros - this.early[0]!.arrivalMicros < ANCHOR_SPAN_MICROS) return;
      this.startWriting();
      return;
    }
    for (const packet of packets) this.emit(packet);
  }

  private startWriting() {
    const early = this.early!;
    this.early = undefined;
    if (early.length === 0) return;
    this.retimer.anchor(early);
    this.out.push(fileHeader());
    this.outBytes += 24;
    for (const packet of early) this.emit(packet);
  }

  private emit(packet: RtpPacket) {
    if (this.sound) {
      // A sound packet that never came would make everything after it play early by its length.
      const fillers = this.lastWritten ? opusFillers(this.lastWritten, packet) : [];
      for (const filler of fillers) this.write(filler);
      this.filled += fillers.length;
      this.lastWritten = packet;
    }
    this.write(packet);
    this.packets++;
  }

  private write(packet: RtpPacket) {
    const placed = this.retimer.place(packet);
    const bytes = withoutHeaderExtension(packet.bytes);
    const record = Buffer.allocUnsafe(RECORD_OVERHEAD + bytes.length);
    writeRecord(record, 0, Math.round(placed.timeMicros), this.manifest.logPort, bytes);
    // The RTP timestamp sits four bytes into the packet, which follows the record's own headers.
    record.writeUInt32BE(placed.rtpTimestamp, RECORD_OVERHEAD + 4);
    // The sequence number, two bytes in, is written without gaps. GStreamer's jitter buffer answers a missing
    // sequence number by holding everything that follows until the missing packet's time has come on the
    // wall clock, which in a conversion (a night in seconds) is never: it queued the rest of the track, and
    // once 65536 packets had piled up (22 minutes of sound) it lost its place, threw half of them away and
    // moved the rest by 22 minutes. Seen on the first night of half an hour (D45): one microphone-like track
    // that had lost two packets three minutes in. What was lost is counted by the `PacketOrderer`; a lost
    // sound packet's place is filled with a lost frame (`emit`, src/opus.ts), and a picture's stays a gap in the
    // RTP timestamps, which is harmless there: each frame carries its own time.
    this.nextSequence ??= packet.sequence & 0xffff;
    record.writeUInt16BE(this.nextSequence, RECORD_OVERHEAD + 2);
    this.nextSequence = (this.nextSequence + 1) & 0xffff;
    this.out.push(record);
    this.outBytes += record.length;
  }

  /** Hands what has been prepared to the sink, and waits until it has been taken. */
  async pump(): Promise<void> {
    if (this.outBytes === 0 || this.failed) return;
    const chunk = Buffer.concat(this.out, this.outBytes);
    this.out = [];
    this.outBytes = 0;
    try {
      this.sink ??= this.openSink(this.manifest);
      await this.sink.write(chunk);
    } catch (error) {
      this.failed = error instanceof Error ? error.message : String(error);
    }
  }

  private counts(): ConversionCounts {
    const { reordered, duplicates, tooLate, missing } = this.orderer;
    return { packets: this.packets, reordered, duplicates, tooLate, missing, reanchored: this.retimer.reanchored, filled: this.filled };
  }

  async finish(): Promise<TrackOutcome> {
    this.take(this.orderer.flush());
    if (this.early) this.startWriting();
    await this.pump();
    if (this.packets === 0) return { unrecorded: "no media arrived" };
    const ended = this.sink ? await this.sink.end().catch((error) => ({ failed: error instanceof Error ? error.message : String(error) })) : { failed: "nothing was written" };
    if (this.failed) return { unrecorded: `conversion failed: ${this.failed}`, counts: this.counts() };
    if ("failed" in ended) return { unrecorded: `conversion failed: ${ended.failed}`, counts: this.counts() };
    if (ended.firstFragmentSeconds === undefined) return { unrecorded: "conversion failed: no playable media in what arrived (no complete frame)", counts: this.counts() };
    const video = mediaOfSource(this.manifest.track.source) === "video";
    const firstMicros = this.retimer.firstTimeMicros! + ended.firstFragmentSeconds * 1e6;
    return {
      recorded: {
        file: relayKeys.file(this.manifest.track.room, this.manifest.track.id),
        mimeType: video ? RELAY_VIDEO_MIME : RELAY_AUDIO_MIME,
        firstFrameAtMs: Math.round(firstMicros / 1000),
        lastFrameAtMs: Math.round(Math.max(firstMicros, this.retimer.lastMicros!) / 1000),
        bytes: ended.bytes,
      },
      counts: this.counts(),
    };
  }
}

/** The real sink: a GStreamer process whose output is uploaded in parts as it comes. */
export const gstFileSink =
  (storage: Storage, program = "gst-launch-1.0") =>
  (manifest: RelayTrackManifest): FileSink => {
    const key = relayKeys.file(manifest.track.room, manifest.track.id);
    const child: ChildProcess = spawn(program, converterArguments(manifest), { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr!.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2000)));
    let spawnError: string | undefined;
    child.on("error", (error) => (spawnError = error.message));
    child.stdin!.on("error", () => {}); // the process died; its exit says why
    const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));

    // The file goes up in parts as GStreamer writes it, except its start: the init boxes and the first part's worth
    // of fragments are held back and uploaded last, as part 1, with the fragment index (`sidx`) put between them.
    let upload: MultipartUpload | undefined;
    let uploadError: string | undefined;
    const indexer = new FragmentIndexer();
    let seen = 0;
    const init: Buffer[] = [];
    const first: Buffer[] = [];
    let firstBytes = 0;
    let firstFull = false;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let nextPart = 2;
    let bytes = 0;
    let head = Buffer.alloc(0);
    let work: Promise<void> = Promise.resolve();
    const sendPart = (number: number, body: Buffer) => {
      work = work.then(async () => {
        if (uploadError) return;
        try {
          upload ??= await storage.multipart(key);
          await upload.part(number, body);
        } catch (error) {
          uploadError = error instanceof Error ? error.message : String(error);
        }
      });
      return work;
    };
    const takeMedia = (chunk: Buffer) => {
      if (!firstFull) {
        first.push(chunk);
        firstBytes += chunk.length;
        firstFull = firstBytes >= PART_BYTES;
        return;
      }
      pending.push(chunk);
      pendingBytes += chunk.length;
      if (pendingBytes >= PART_BYTES) {
        const body = Buffer.concat(pending, pendingBytes);
        pending = [];
        pendingBytes = 0;
        // Hold GStreamer back while the part goes up, so parts do not pile up in memory.
        child.stdout!.pause();
        void sendPart(nextPart++, body).then(() => child.stdout!.resume());
      }
    };
    child.stdout!.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      // The start of the file, for its first fragment's time.
      if (head.length < 256 * 1024) head = Buffer.concat([head, chunk]);
      indexer.push(chunk);
      const start = seen;
      seen += chunk.length;
      // Everything before the first fragment is the init boxes.
      const initBytes = indexer.firstFragmentAt === undefined ? chunk.length : Math.max(0, Math.min(chunk.length, indexer.firstFragmentAt - start));
      if (initBytes > 0) init.push(chunk.subarray(0, initBytes));
      if (initBytes < chunk.length) takeMedia(chunk.subarray(initBytes));
    });

    return {
      write: async (pcap) => {
        if (spawnError) throw new Error(`could not start ${program}: ${spawnError}`);
        if (child.exitCode !== null) throw new Error(`${program} stopped early (${child.exitCode}): ${stderr.trim().split("\n").at(-1) ?? ""}`);
        if (!child.stdin!.write(pcap)) await Promise.race([once(child.stdin!, "drain"), exited]);
      },
      end: async () => {
        child.stdin!.end();
        const code = await exited;
        await work;
        const fail = async (failed: string) => {
          await upload?.abort().catch(() => {});
          return { failed };
        };
        if (spawnError) return fail(`could not start ${program}: ${spawnError}`);
        if (code !== 0) return fail(`${program} exited with ${code}: ${stderr.trim().split("\n").at(-1) ?? ""}`);
        // Nothing is put at the key for a track that produced no frame.
        const start = firstFragmentSeconds(head);
        if (start === undefined) return fail("no playable media in what arrived (no complete frame)");
        if (pendingBytes > 0) await sendPart(nextPart++, Buffer.concat(pending, pendingBytes));
        const sidx = indexer.sidx() ?? Buffer.alloc(0);
        bytes += sidx.length;
        await sendPart(1, Buffer.concat([...init, sidx, ...first]));
        if (uploadError || !upload) return fail(`upload failed: ${uploadError ?? "nothing was uploaded"}`);
        try {
          await upload!.complete();
        } catch (error) {
          return fail(`upload failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        return { bytes, firstFragmentSeconds: start };
      },
    };
  };

export type ConvertedTrack = { readonly manifest: RelayTrackManifest; readonly outcome: TrackOutcome };

const withRetries = async <T>(what: () => Promise<T>, tries = 4): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await what();
    } catch (error) {
      if (attempt >= tries) throw error;
      await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
    }
  }
};

/**
 * Converts every track of one relay run of a room. One pass over the run's
 * pieces; a track's GStreamer process lives from its first packet until a
 * while after its last, so no more run at once than tracks were live at once.
 */
export const convertRun = async (
  storage: Pick<Storage, "list" | "get">,
  room: string,
  run: string,
  manifests: readonly RelayTrackManifest[],
  openSink: (manifest: RelayTrackManifest) => FileSink,
  note: (message: string) => void = () => {},
): Promise<ConvertedTrack[]> => {
  const pieces = (await withRetries(() => storage.list(relayKeys.packetLogRunPrefix(room, run))))
    .filter((object) => parsePacketLogKey(object.key) !== undefined)
    .sort((a, b) => (a.key < b.key ? -1 : 1));
  const byPort = new Map<number, TrackConversion[]>();
  const open = new Set<TrackConversion>();
  const done = new Map<TrackConversion, Promise<TrackOutcome>>();
  for (const manifest of manifests) {
    const conversion = new TrackConversion(manifest, openSink);
    byPort.set(manifest.logPort, [...(byPort.get(manifest.logPort) ?? []), conversion]);
    open.add(conversion);
  }

  for (const piece of pieces) {
    let body: Buffer;
    try {
      body = await withRetries(() => storage.get(piece.key));
    } catch (error) {
      // A piece that cannot be read is a gap in every track, not the end of the night.
      note(`packet log piece ${piece.key} could not be read and is skipped: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    let newest = 0;
    for (const record of readRecords(body)) {
      if (isRtcp(record.payload)) continue;
      newest = Math.max(newest, record.timeMicros);
      const conversion = byPort.get(record.port)?.find((c) => open.has(c) && c.owns(record.payload));
      conversion?.push(record);
    }
    await Promise.all([...open].map((conversion) => conversion.pump()));
    // A track that ended a good while before this piece is finished now, to free its process.
    for (const conversion of open) {
      const { ended, endedAtMicros } = conversion.manifest;
      if (ended && endedAtMicros !== undefined && newest > endedAtMicros + 10_000_000 && conversion.seenUntilMicros > 0) {
        open.delete(conversion);
        done.set(conversion, conversion.finish());
      }
    }
  }
  for (const conversion of open) done.set(conversion, conversion.finish());
  const results: ConvertedTrack[] = [];
  for (const [conversion, outcome] of done) results.push({ manifest: conversion.manifest, outcome: await outcome });
  return results;
};
