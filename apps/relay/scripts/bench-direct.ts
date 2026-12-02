// What does it cost to hand every RTP packet of a five-person night to our own
// code in Node? Receives the streams of scripts/rtp-blast.ts on PlainTransports and
// taps each with a DirectTransport consumer's "rtp" event.
//
//   node scripts/bench-direct.ts <base port> <seconds> [copy]
//
// With "copy", each packet is also appended to a growing buffer with a 16-byte
// record header, as the packet log does, and the buffer is dropped every 2 s.
// Prints packets/s and the CPU of this process and of the worker process.
import { readFileSync } from "node:fs";
import * as mediasoup from "mediasoup";
import { NIGHT_STREAMS } from "./rtp-blast.ts";

const basePort = Number(process.argv[2]);
const seconds = Number(process.argv[3]);
const copy = process.argv[4] === "copy";

/** User + system CPU seconds of a process, from /proc. */
const cpuSeconds = (pid: number): number => {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return (Number(fields[11]) + Number(fields[12])) / 100;
};
const rssMb = (pid: number): number => {
  const line = readFileSync(`/proc/${pid}/status`, "utf8").split("\n").find((l) => l.startsWith("VmRSS"));
  return Math.round(Number(line?.split(/\s+/)[1]) / 1024);
};

const worker = await mediasoup.createWorker({ logLevel: "warn" });
const router = await worker.createRouter({
  mediaCodecs: [{ kind: "audio", mimeType: "audio/opus", clockRate: 48000, channels: 2 }],
});
const direct = await router.createDirectTransport();

let packets = 0;
let bytes = 0;
let log = Buffer.allocUnsafe(8 * 1024 * 1024);
let used = 0;

for (let i = 0; i < NIGHT_STREAMS.length; i++) {
  const plain = await router.createPlainTransport({
    listenInfo: { protocol: "udp", ip: "127.0.0.1", port: basePort + i },
    rtcpMux: true,
    comedia: true,
  });
  const producer = await plain.produce({
    kind: "audio",
    rtpParameters: {
      codecs: [{ mimeType: "audio/opus", payloadType: 100, clockRate: 48000, channels: 2 }],
      encodings: [{ ssrc: 1000 + i }],
    },
  });
  const consumer = await direct.consume({ producerId: producer.id, rtpCapabilities: router.rtpCapabilities });
  consumer.on("rtp", (packet) => {
    packets++;
    bytes += packet.length;
    if (copy) {
      if (used + 16 + packet.length > log.length) used = 0;
      log.writeUInt32LE(packet.length, used);
      log.writeDoubleLE(performance.now(), used + 4);
      log.writeUInt32LE(i, used + 12);
      packet.copy(log, used + 16);
      used += 16 + packet.length;
    }
  });
}
console.log("ready");

// How late timers fire while packets pour in: a measure of how busy the event loop is.
let worstLagMs = 0;
let last = performance.now();
setInterval(() => {
  const now = performance.now();
  worstLagMs = Math.max(worstLagMs, now - last - 10);
  last = now;
}, 10);

await new Promise((r) => setTimeout(r, 3000));
worstLagMs = 0;
const before = { packets, bytes, node: cpuSeconds(process.pid), worker: cpuSeconds(worker.pid) };
await new Promise((r) => setTimeout(r, seconds * 1000));
const node = ((cpuSeconds(process.pid) - before.node) / seconds) * 100;
const work = ((cpuSeconds(worker.pid) - before.worker) / seconds) * 100;
console.log(
  `node${copy ? "+copy" : ""}: ${Math.round((packets - before.packets) / seconds)} packets/s, ` +
    `${(((bytes - before.bytes) * 8) / seconds / 1e6).toFixed(2)} Mbit/s, ` +
    `cpu node ${node.toFixed(1)}% + worker ${work.toFixed(1)}% = ${(node + work).toFixed(1)}% of one core, ` +
    `rss node ${rssMb(process.pid)} MB + worker ${rssMb(worker.pid)} MB, worst timer lag ${worstLagMs.toFixed(1)} ms`,
);
worker.close();
process.exit(0);
