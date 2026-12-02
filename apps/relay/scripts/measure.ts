// What a five-person night costs the relay: CPU and memory of its three
// processes (Node, mediasoup's worker, the GStreamer recorder) at steady state.
//
//   scripts/test-env.sh scripts/dev.sh up
//   scripts/test-env.sh node scripts/measure.ts [--people 5] [--feeds 2] [--seconds 60]
//
// Five people in headless Chromium (a browser each), each publishing a camera
// (a real 720p picture, two H.264 layers as the room page sends them) and a
// microphone and watching everyone else and one game feed; ffmpeg publishes
// the game feeds over WHIP (1080p60, 7 Mbit/s, copied). The browsers encode
// and decode on the same machine, which disturbs the measurement: the load
// average and the busiest other processes are printed with it.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { cleanUp, closeRoom, join, on, openRoom, type Person, person, relayPids, say, sleep, StandInApi, stats, usage, whipPublish, whipToken } from "./lib.ts";

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : Number(process.argv[i + 1]);
};
const people = arg("people", 5);
const feeds = arg("feeds", 2);
const seconds = arg("seconds", 60);
const HERE = new URL("..", import.meta.url).pathname;
const media = (name: string) => `${HERE}.tools/media/${name}`;

const api = new StandInApi();
await api.start();
const room = randomUUID();
await openRoom(room);
const pids = relayPids();
say(`room ${room}; host pids ${JSON.stringify(pids)}; ${readFileSync("/proc/cpuinfo", "utf8").match(/model name\s*:\s*(.*)/)?.[1]}`);

const persons: Person[] = [];
let first: { camera: string; mic: string } | undefined;
for (let i = 0; i < people; i++) {
  const who = await person(api, `person${i + 1}`, { cameraFile: media("camera.mjpeg"), microphoneFile: media("voice.wav") });
  await join(who, room);
  const tracks = await on(who, "publishCameraAndMic");
  first ??= tracks;
  persons.push(who);
  if (i === 0) {
    // What the relay receives of a camera's two layers in its first seconds (the page's caps: 200 kbit/s and 1.7 Mbit/s).
    const samples: string[] = [];
    for (let s = 1; s <= 12; s++) {
      await sleep(1000);
      const layers = (await stats()).rooms.find((r: any) => r.room === room)?.tracks.find((t: any) => t.id === tracks.camera)?.layers ?? [];
      samples.push(`${s}s ${layers.map((l: any) => `${l.rid ?? "-"}=${Math.round(l.bitrate / 1000)}`).join(" ")}`);
    }
    console.log(`  person1's camera as mediasoup receives it, kbit/s per layer: ${samples.join(" | ")}`);
  }
}
for (let i = 0; i < feeds; i++) whipPublish(media("game.mkv"), await whipToken(room, `user-person${i + 1}`, `person${i + 1}`, randomUUID(), `Switch${i + 1}`), { quiet: true });
await sleep(3000);
for (const [i, who] of persons.entries()) {
  const watching = await on(who, "watchAll", ["Switch1"]);
  if (i === 0) say(`each person watches ${watching} tracks`);
}

// Let everything settle, then measure a steady stretch.
await sleep(10_000);
const names = ["relay", "worker", "recorder"] as const;
const before = Object.fromEntries(names.map((name) => [name, usage(pids[name])]));
const statsBefore = (await stats()).rooms.find((r: any) => r.room === room);
const started = Date.now();
await sleep(seconds * 1000);
const measured = (Date.now() - started) / 1000;
const after = await stats();
const roomAfter = after.rooms.find((r: any) => r.room === room);
console.log(`\nsteady state over ${measured.toFixed(0)} s (per cent of one core, resident memory):`);
let total = 0;
let memory = 0;
for (const name of names) {
  const now = usage(pids[name]);
  const then = before[name];
  if (!now || !then) continue;
  const cpu = ((now.cpu - then.cpu) / measured) * 100;
  total += cpu;
  memory += now.rssMb;
  console.log(`  ${name.padEnd(9)} cpu ${cpu.toFixed(1).padStart(5)}%   rss ${String(now.rssMb).padStart(4)} MB   threads ${now.threads}`);
}
console.log(`  total     cpu ${total.toFixed(1).padStart(5)}%   rss ${String(memory).padStart(4)} MB`);
console.log(`  packet log: ${Math.round((roomAfter.log.packets - statsBefore.log.packets) / measured)} packets/s, ${(((roomAfter.log.bytes - statsBefore.log.bytes) * 8) / measured / 1e6).toFixed(2)} Mbit/s, ${roomAfter.log.uploadedPieces} pieces uploaded, ${roomAfter.log.failedUploads} failed, ${roomAfter.log.backlog} waiting`);
console.log(`  tracks ${roomAfter.tracks.length}, browser consumers ${roomAfter.consumers}; live pieces uploaded ${after.recorder.uploadedPieces}, failed ${after.recorder.failedUploads}, recorder restarts ${after.recorder.restarts}`);
const camera = roomAfter.tracks.find((t: any) => t.id === first!.camera);
const cameraBefore = statsBefore.tracks.find((t: any) => t.id === first!.camera);
console.log(`  person1's camera, kbit/s per layer as mediasoup receives it now: ${camera.layers.map((l: any) => `${l.rid}=${Math.round(l.bitrate / 1000)}`).join(" ")}; in the packet log over the stretch: ${Math.round(((camera.loggedBytes - cameraBefore.loggedBytes) * 8) / measured / 1000)} kbit/s`);
console.log(`  load average ${readFileSync("/proc/loadavg", "utf8").trim()}; cores ${execFileSync("nproc").toString().trim()}`);
console.log("  the busiest processes on the machine at the end:");
console.log(execFileSync("ps", ["-eo", "pcpu,comm", "--sort=-pcpu"]).toString().split("\n").slice(1, 9).map((l) => `    ${l.trim()}`).join("\n"));
console.log(`\nperson1 sends: ${JSON.stringify(await on(persons[0]!, "sent"))}`);
console.log("person1 receives:");
for (const r of (await on(persons[0]!, "received")) as unknown[]) console.log(`   ${JSON.stringify(r)}`);

// The close: how long the files take, and what the relay's memory does meanwhile.
cleanUp();
await sleep(2000);
const closeStarted = Date.now();
await closeRoom(room);
let peak = 0;
const watch = setInterval(() => (peak = Math.max(peak, usage(pids.relay)?.rssMb ?? 0)), 200);
const closed = await api.waitFor("room-closed", (c) => c.room === room, 600);
clearInterval(watch);
const length = Math.max(...closed.recorded.map((r) => r.lastFrameAtMs)) - Math.min(...closed.recorded.map((r) => r.firstFrameAtMs));
console.log(`\nclose: ${closed.recorded.length} files (${(closed.recorded.reduce((n, r) => n + r.bytes, 0) / 1e6).toFixed(0)} MB, a night of ${(length / 1000).toFixed(0)} s) made in ${((Date.now() - closeStarted) / 1000).toFixed(1)} s; ${closed.unrecorded.length} tracks without a file; the relay's memory peaked at ${peak} MB meanwhile`);
await api.stop();
process.exit(0);
