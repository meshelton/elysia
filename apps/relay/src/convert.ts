// Turns a room's packet log into one playable MP4 per track, after the fact.
//
//   node src/convert.ts <room> <output directory> [--keep-order]
//
// Our part is small: fetch the pcap pieces, split them by track, put each
// track's packets in sending order and stamp them with times derived from
// their RTP timestamps (src/packets.ts). GStreamer does the rest: `pcapparse`
// reads the result, `rtph264depay`/`rtpopusdepay` take the media out of RTP,
// and `isofmp4mux` writes the file. With --keep-order the packets are handed over
// exactly as logged and GStreamer's `rtpjitterbuffer` is asked to sort them;
// docs/spikes/mediasoup-relay.md says why that is not the default.
//
// Also writes tracks.json: when each file's first frame happened on the relay's
// clock, and on the publisher's clock when its sender reports were logged.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { inOrder, senderReports, timestampZeroOnPublisherClock, timestampZeroOnRelayClock } from "./packets.ts";
import { fileHeader, type PcapRecord, readRecords, RECORD_OVERHEAD, writeRecord } from "./pcap.ts";
import { getObject, listObjects, s3ConfigFromEnv } from "./s3.ts";

const [room, outArg] = process.argv.slice(2);
const keepOrder = process.argv.includes("--keep-order");
if (!room || !outArg) {
  console.error("usage: node src/convert.ts <room> <output directory> [--keep-order]");
  process.exit(1);
}
const out = resolve(outArg);
mkdirSync(out, { recursive: true });
const s3 = s3ConfigFromEnv();
const GST_IMAGE = process.env["RELAY_TOOLS_IMAGE"] ?? "sc-relay-tools";

type Manifest = {
  id: string;
  peer: string;
  kind: "audio" | "video";
  source: string;
  label: string;
  logPort: number;
  codec: { clockRate: number };
  logged?: { payloadType: number; ssrc?: number };
  endedAtMicros?: number;
  startedAtMicros?: number;
  simulcastLayers: number;
};

const pcapOf = (records: { timeMicros: number; port: number; payload: Uint8Array }[]): Buffer => {
  const size = 24 + records.reduce((n, r) => n + RECORD_OVERHEAD + r.payload.length, 0);
  const file = Buffer.alloc(size);
  fileHeader().copy(file, 0);
  let at = 24;
  for (const r of records) at = writeRecord(file, at, r.timeMicros, r.port, r.payload);
  return file;
};

const started = Date.now();
const pieces = (await listObjects(s3, `raw/${room}/pcap/`)).filter((o) => o.key.endsWith(".pcap"));
const records: PcapRecord[] = [];
for (const piece of pieces) records.push(...readRecords(await getObject(s3, piece.key)));
const manifests: Manifest[] = [];
for (const object of await listObjects(s3, `raw/${room}/tracks/`)) manifests.push(JSON.parse((await getObject(s3, object.key)).toString()));
manifests.sort((a, b) => a.logPort - b.logPort);
const only = process.argv.find((a) => a.startsWith("--track="))?.slice(8);
console.log(`${pieces.length} pieces, ${records.length} packets, ${manifests.length} tracks`);
// The whole log as one file, for Wireshark.
writeFileSync(`${out}/room.pcap`, pcapOf(records));

const results: object[] = [];
for (const manifest of manifests) {
  // A relay that restarted mid-night hands out the same ports again, so a
  // track's packets are those on its port with its SSRC; its sender reports
  // (which carry the publisher's SSRC) are those on its port while it ran.
  const mine = records.filter((r) => {
    if (r.port !== manifest.logPort || r.payload.length < 12) return false;
    if (r.payload[1] === 200) return r.timeMicros >= manifest.startedAtMicros! - 1e6 && r.timeMicros <= (manifest.endedAtMicros ?? Infinity) + 1e6;
    return manifest.logged?.ssrc === undefined || r.payload.readUInt32BE(8) === manifest.logged.ssrc;
  });
  if (manifest.startedAtMicros === undefined || (only && manifest.id !== only)) continue;
  const { packets, reordered, duplicates, missing } = inOrder(mine);
  if (packets.length === 0) continue;
  const clockRate = manifest.codec.clockRate;
  const name = `${manifest.peer}-${manifest.source}-${manifest.id.slice(0, 4)}`.replace(/[^\w-]/g, "_");
  const zeroOnRelay = timestampZeroOnRelayClock(packets, clockRate);
  // A simulcast camera's sender reports are per layer, in each layer's own
  // timestamps, while mediasoup hands us one stitched stream: not comparable.
  const zeroOnPublisher = manifest.simulcastLayers === 1 ? timestampZeroOnPublisherClock(senderReports(mine), packets, clockRate) : undefined;
  const firstTimestamp = packets[0]!.timestamp;

  // Ordered, and timed by the sender's RTP clock placed on the relay's clock.
  const retimed = packets.map((p) => ({ timeMicros: Math.round(zeroOnRelay + (p.timestamp / clockRate) * 1e6), port: manifest.logPort, payload: p.bytes }));
  const input = keepOrder ? `${name}.logged.pcap` : `${name}.pcap`;
  writeFileSync(`${out}/${input}`, keepOrder ? pcapOf(mine.filter((r) => r.payload[1] !== 200)) : pcapOf(retimed));

  const caps =
    manifest.kind === "video"
      ? `application/x-rtp,media=video,clock-rate=90000,encoding-name=H264,payload=${manifest.logged?.payloadType}`
      : `application/x-rtp,media=audio,clock-rate=48000,encoding-name=OPUS,payload=${manifest.logged?.payloadType}`;
  // avc3 keeps the H.264 parameter sets in the stream, so a camera that changes
  // resolution part-way (browsers do, and simulcast starts small) stays one file.
  const depay =
    manifest.kind === "video" ? "rtph264depay ! h264parse config-interval=-1 ! video/x-h264,stream-format=avc3 ! h264timestamper" : "rtpopusdepay ! opusparse";
  // The jitter buffer is needed even for packets already in order: it is what
  // gives each buffer its timestamp from the RTP timestamp (mode=none: from that
  // alone, not from arrival times). Without it the muxer refuses the stream.
  const pipeline = `filesrc location=/work/${input} ! pcapparse dst-port=${manifest.logPort} caps="${caps}" ! rtpjitterbuffer mode=none latency=1000 ! ${depay} ! isofmp4mux fragment-duration=2000000000 ! filesink location=/work/${name}.mp4`;
  execFileSync("docker", ["--context", "default", "run", "--rm", "-u", `${process.getuid!()}:${process.getgid!()}`, "-v", `${out}:/work`, GST_IMAGE, "bash", "-c", `gst-launch-1.0 -q ${pipeline}`], { stdio: ["ignore", "inherit", "inherit"] });

  const result = {
    file: `${name}.mp4`,
    peer: manifest.peer,
    source: manifest.source,
    kind: manifest.kind,
    label: manifest.label,
    packets: packets.length,
    arrivedOutOfOrder: reordered,
    duplicates,
    neverArrived: missing,
    // When the file's first frame happened, microseconds since 1970.
    startOnRelayClockMicros: Math.round(zeroOnRelay + (firstTimestamp / clockRate) * 1e6),
    startOnPublisherClockMicros: zeroOnPublisher === undefined ? null : Math.round(zeroOnPublisher + (firstTimestamp / clockRate) * 1e6),
    lastPacketMicros: packets.at(-1)!.arrivalMicros,
  };
  results.push(result);
  console.log(JSON.stringify(result));
}
writeFileSync(`${out}/tracks.json`, JSON.stringify(results, null, 2));
console.log(`converted in ${((Date.now() - started) / 1000).toFixed(1)} s`);
