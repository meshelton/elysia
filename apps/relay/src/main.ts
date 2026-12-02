// The relay service: reads its settings, starts mediasoup, the live recorder
// and the HTTP front, and on SIGTERM writes down what it has before it goes.
//
//   browsers   one WebSocket at /v1/signal (signal.ts), media with mediasoup-client
//   OBS/ffmpeg WHIP at /v1/whip (relay.ts, sdp.ts)
//   the API    signed commands under /v1/rooms (http.ts); signed callbacks back (callbacks.ts)
//   recording  the packet log (packetLog.ts) is the record of the night;
//              the live recorder (liveRecorder.ts, recorder/recorder.py) writes
//              pieces that can be read while the night goes on;
//              at the close each track's file is made from the log (convert.ts, finish.ts)
//
// The contract is packages/core/src/relay.ts (docs/DECISIONS.md, D41 and D42).
import { CallbackQueue, httpCallbackSender } from "./callbacks.ts";
import { parseConfig } from "./config.ts";
import { startHttp } from "./http.ts";
import { LiveRecorder } from "./liveRecorder.ts";
import { Relay } from "./relay.ts";
import { s3Storage } from "./s3.ts";

const parsed = parseConfig(process.env);
if (!parsed.ok) {
  console.error("relay: cannot start:\n" + parsed.problems.map((problem) => `  ${problem}`).join("\n"));
  process.exit(2);
}
const config = parsed.config;
const storage = s3Storage(config.s3);

const recorder = config.liveRecorder
  ? new LiveRecorder(config.recorderCommand ?? ["python3", "-u", new URL("../recorder/recorder.py", import.meta.url).pathname], config.spoolDir, storage)
  : undefined;
await recorder?.start();

const callbacks = new CallbackQueue(httpCallbackSender(config.apiUrl, config.secret), (message) => console.error(`relay: ${message}`));
const relay = await Relay.start(config, {
  storage,
  callbacks,
  recorder,
  onWorkerDied: () => {
    // mediasoup's worker holds every room; without it there is nothing to carry on with.
    console.error("relay: mediasoup's worker died; exiting so that the supervisor starts a new relay");
    process.exit(1);
  },
});
const http = await startHttp(config, relay);
console.log(
  `relay: run ${relay.run}, http ${config.httpPort}, media ${config.mediaPort} on ${config.listenIps.join(", ")}${config.announcedAddress ? ` (announced as ${config.announcedAddress})` : ""}, live recorder ${recorder ? "on" : "off"}`,
);

let ending = false;
const end = (signal: string) => {
  if (ending) return;
  ending = true;
  console.log(`relay: ${signal}: writing manifests and flushing the packet log`);
  // Whatever happens, do not outstay a supervisor's patience.
  setTimeout(() => process.exit(1), 20_000).unref();
  void http
    .close()
    .then(() => relay.shutdown())
    .then(
      () => process.exit(0),
      (error) => {
        console.error("relay: shutdown failed:", error);
        process.exit(1);
      },
    );
};
process.on("SIGINT", () => end("SIGINT"));
process.on("SIGTERM", () => end("SIGTERM"));
