// Sends synthetic RTP shaped like a five-person night to consecutive UDP ports,
// for the two DirectTransport benchmarks (scripts/bench-direct.ts and bench-rust/).
//
//   node scripts/rtp-blast.ts <base port> <seconds>
//
// The streams: five cameras (300 packets/s of 1100 bytes, about 2.6 Mbit/s),
// five microphones (50 packets/s of 120 bytes) and two game feeds (850 packets/s
// of 1150 bytes, about 7.8 Mbit/s). The payload is noise; both benchmarks declare
// every stream as Opus so mediasoup forwards it without waiting for a keyframe.
import { createSocket } from "node:dgram";

export const NIGHT_STREAMS = [
  ...Array.from({ length: 5 }, () => ({ packetsPerSecond: 300, bytes: 1100 })),
  ...Array.from({ length: 5 }, () => ({ packetsPerSecond: 50, bytes: 120 })),
  ...Array.from({ length: 2 }, () => ({ packetsPerSecond: 850, bytes: 1150 })),
];

const isMain = process.argv[1]?.endsWith("rtp-blast.ts");
if (isMain) {
  const basePort = Number(process.argv[2]);
  const seconds = Number(process.argv[3]);
  const started = performance.now();
  const sockets = NIGHT_STREAMS.map((stream, i) => {
    const socket = createSocket("udp4");
    const packet = Buffer.alloc(stream.bytes, 0x55);
    packet[0] = 0x80; // RTP version 2, no padding, no extension
    packet[1] = 100; // payload type
    packet.writeUInt32BE(1000 + i, 8); // SSRC
    return { socket, packet, stream, sent: 0, port: basePort + i };
  });
  const tick = () => {
    const elapsed = (performance.now() - started) / 1000;
    if (elapsed > seconds) {
      for (const s of sockets) s.socket.close();
      return;
    }
    for (const s of sockets) {
      const due = Math.floor(elapsed * s.stream.packetsPerSecond);
      while (s.sent < due) {
        s.packet.writeUInt16BE(s.sent & 0xffff, 2);
        s.packet.writeUInt32BE((s.sent * 960) >>> 0, 4);
        s.socket.send(s.packet, s.port, "127.0.0.1");
        s.sent++;
      }
    }
    setTimeout(tick, 2);
  };
  tick();
}
