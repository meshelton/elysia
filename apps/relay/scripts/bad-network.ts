// A bad network between a WHIP publisher and the relay, in user space: a UDP
// forwarder that loses, delays and so reorders what the publisher sends. What
// the relay sends back (retransmission requests, DTLS, ICE answers) passes clean.
//
//   node scripts/bad-network.ts <listen port> <relay media port> <loss %> <delay ms> <jitter ms>
//
// Start the relay with RELAY_WHIP_CANDIDATE_PORT=<listen port>, so its WHIP
// answers send publishers here instead of straight to the relay.
//
// Why not `tc netem`: this machine's running kernel has no netem module to
// load, and loading one needs root. This does what `netem loss L% delay D J`
// does to one direction: each packet is dropped with probability L, the rest
// are held for D plus or minus J (uniform), so packets overtake each other
// whenever J is more than the gap between them.
import { createSocket, type Socket } from "node:dgram";

const [listenPort, relayPort, lossPercent, delayMs, jitterMs] = process.argv.slice(2).map(Number);
const front = createSocket("udp4");
const upstreams = new Map<string, Socket>(); // one socket towards the relay per publisher address
const counts = { fromPublisher: 0, dropped: 0, fromRelay: 0 };

front.on("message", (packet, from) => {
  const key = `${from.address}:${from.port}`;
  let upstream = upstreams.get(key);
  if (!upstream) {
    upstream = createSocket("udp4");
    upstream.on("message", (reply) => {
      counts.fromRelay++;
      front.send(reply, from.port, from.address);
    });
    upstreams.set(key, upstream);
  }
  counts.fromPublisher++;
  if (Math.random() * 100 < lossPercent!) {
    counts.dropped++;
    return;
  }
  const hold = Math.max(0, delayMs! + (Math.random() * 2 - 1) * jitterMs!);
  const socket = upstream;
  setTimeout(() => socket.send(packet, relayPort!, "127.0.0.1"), hold);
});
front.bind(listenPort, "127.0.0.1", () => console.log(`bad network on ${listenPort} -> ${relayPort}: loss ${lossPercent}%, delay ${delayMs} ms +/- ${jitterMs} ms`));

const finish = () => {
  console.log(`bad network: ${counts.fromPublisher} packets from publishers, ${counts.dropped} dropped (${((counts.dropped / Math.max(1, counts.fromPublisher)) * 100).toFixed(1)}%), ${counts.fromRelay} packets back`);
  process.exit(0);
};
process.on("SIGINT", finish);
process.on("SIGTERM", finish);
