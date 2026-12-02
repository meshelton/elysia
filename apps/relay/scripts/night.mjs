// A scripted game night against a running relay: N people in headless Chromium
// (fake camera and microphone) each publish a camera and a microphone and watch
// everyone else plus one game feed; ffmpeg publishes the game feeds over WHIP.
// Measures the CPU and memory of the relay's three processes at steady state.
//
//   node scripts/night.mjs --room night1 --people 5 --feeds 2 --seconds 60 --game /path/to/game.mkv
//
// Other switches:
//   --scale-at 20        the first person halves their camera's resolution after 20 s
//   --leave-at 30        the last person's browser is killed after 30 s (no goodbye)
//   --no-watch           nobody watches (to separate the cost of forwarding)
//   --keep-open          do not close the room at the end (for crash tests)
//   --camera-file f      an .mjpeg or .y4m file as every camera's picture, instead of
//                        Chromium's test pattern (which compresses to almost nothing)
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : process.argv[i + 1];
};
const flag = (name) => process.argv.includes(`--${name}`);
const RELAY = arg("relay", "http://127.0.0.1:8787");
const TOKEN = arg("token", "dev-token");
const room = arg("room", `night-${Date.now()}`);
const people = Number(arg("people", 5));
const feeds = Number(arg("feeds", 1));
const seconds = Number(arg("seconds", 60));
const game = arg("game");
const scaleAt = Number(arg("scale-at", 0));
const leaveAt = Number(arg("leave-at", 0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = async () => (await fetch(`${RELAY}/stats?token=${TOKEN}`)).json();

/** User + system CPU seconds and resident memory of a process and its threads. */
const usage = (pid) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    return {
      cpu: (Number(fields[11]) + Number(fields[12])) / 100,
      rssMb: Math.round(Number(status.match(/VmRSS:\s+(\d+)/)?.[1] ?? 0) / 1024),
      threads: Number(status.match(/Threads:\s+(\d+)/)?.[1] ?? 0),
    };
  } catch {
    return undefined;
  }
};
/** The recorder runs in a container; this is its process as the host sees it. */
const recorderPid = () => {
  try {
    return Number(execFileSync("docker", ["--context", "default", "inspect", "-f", "{{.State.Pid}}", "sc-relay-recorder"], { stdio: ["ignore", "pipe", "ignore"] }).toString());
  } catch {
    return undefined;
  }
};

const first = await stats();
const pids = { relay: first.pid, worker: first.workerPid, recorder: recorderPid() };
console.log(`room ${room}; pids`, pids);

const browsers = [];
const servers = []; // each browser's own process, so one can be killed outright
const pages = [];
const publishers = [];
// Whatever happens, leave no browser or ffmpeg behind.
const cleanUp = () => {
  for (const child of publishers) child.kill("SIGKILL");
  for (const server of servers) server.process().kill("SIGKILL");
};
process.on("uncaughtException", (error) => {
  console.error(error);
  cleanUp();
  process.exit(1);
});
process.on("unhandledRejection", (error) => {
  console.error(error);
  cleanUp();
  process.exit(1);
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => (cleanUp(), process.exit(1)));
for (let i = 0; i < people; i++) {
  // A browser per person, so one can be killed without the others noticing.
  const server = await chromium.launchServer({
    executablePath: "/usr/bin/chromium",
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      ...(arg("camera-file") ? [`--use-file-for-fake-video-capture=${arg("camera-file")}`] : []),
    ],
  });
  servers.push(server);
  const browser = await chromium.connect(server.wsEndpoint());
  browsers.push(browser);
  const page = await browser.newPage();
  page.on("pageerror", (error) => console.log(`person${i + 1} page error:`, error.message));
  await page.goto(`${RELAY}/?token=${TOKEN}`);
  const joined = await page.evaluate(([r, p]) => window.relay.join(r, p), [room, `person${i + 1}`]);
  const published = await page.evaluate(() => window.relay.publishCameraAndMic());
  if (i === 0) console.log("joined:", joined, "published:", published);
  pages.push(page);
}

for (let i = 0; i < feeds; i++) {
  if (!game) throw new Error("--game <file> is needed for game feeds");
  const child = spawn(
    "ffmpeg",
    ["-v", "error", "-re", "-readrate_initial_burst", "0.01", "-stream_loop", "-1", "-i", game, "-c", "copy", "-f", "whip", "-authorization", TOKEN, `${RELAY}/whip/${room}?peer=obs${i + 1}&label=Switch${i + 1}`],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  publishers.push(child);
}
await sleep(3000);

if (!flag("no-watch")) {
  for (const [i, page] of pages.entries()) {
    const watching = await page.evaluate(() => window.relay.watchAll(["Switch1"]));
    if (i === 0) console.log(`each person watches ${watching} tracks`);
  }
}

// Let everything settle, then measure a steady stretch.
await sleep(8000);
const before = Object.fromEntries(Object.entries(pids).map(([name, pid]) => [name, usage(pid)]));
const beforeStats = await stats();
const startedMeasuring = Date.now();
let scaled = false;
let left = false;
while (Date.now() - startedMeasuring < seconds * 1000) {
  await sleep(1000);
  const elapsed = (Date.now() - startedMeasuring) / 1000;
  if (scaleAt && !scaled && elapsed >= scaleAt) {
    scaled = true;
    await pages[0].evaluate(() => window.relay.scaleCamera(2));
    console.log(`${new Date().toISOString()} person1 halved their camera's resolution`);
  }
  if (leaveAt && !left && elapsed >= leaveAt) {
    left = true;
    browsers.pop();
    pages.pop();
    servers.pop().process().kill("SIGKILL");
    console.log(`${new Date().toISOString()} killed person${people}'s browser`);
  }
}
const measured = (Date.now() - startedMeasuring) / 1000;
const afterStats = await stats();
console.log(`\nsteady state over ${measured.toFixed(0)} s (per cent of one core, resident memory):`);
let total = 0;
for (const [name, pid] of Object.entries(pids)) {
  const now = usage(pid);
  if (!now || !before[name]) continue;
  const cpu = ((now.cpu - before[name].cpu) / measured) * 100;
  total += cpu;
  console.log(`  ${name.padEnd(9)} cpu ${cpu.toFixed(1).padStart(5)}%   rss ${String(now.rssMb).padStart(4)} MB   threads ${now.threads}`);
}
console.log(`  total     cpu ${total.toFixed(1).padStart(5)}%`);
const roomBefore = beforeStats.rooms.find((r) => r.name === room);
const roomAfter = afterStats.rooms.find((r) => r.name === room);
if (roomAfter?.log && roomBefore?.log) {
  console.log(`  packet log: ${Math.round((roomAfter.log.packets - roomBefore.log.packets) / measured)} packets/s, ${(((roomAfter.log.bytes - roomBefore.log.bytes) * 8) / measured / 1e6).toFixed(2)} Mbit/s, failed uploads ${roomAfter.log.failedUploads}`);
}
console.log(`  tracks ${roomAfter?.tracks.length}, browser consumers ${roomAfter?.consumers}, recorder`, afterStats.recorder?.stats);
console.log(`  load average ${readFileSync("/proc/loadavg", "utf8").trim()}`);

if (pages[0]) {
  console.log("\nperson1 sends:", JSON.stringify(await pages[0].evaluate(() => window.relay.sent())));
  const received = await pages[0].evaluate(() => window.relay.received());
  console.log("person1 receives:");
  for (const r of received) console.log("  ", JSON.stringify(r));
}

if (!flag("keep-open")) {
  for (const child of publishers) child.kill("SIGINT");
  for (const page of pages) await page.evaluate(() => window.relay.leave()).catch(() => {});
  await sleep(1500);
  for (const server of servers) await server.close().catch(() => {});
  // Give the recorder time to write each track's last piece, then end the night.
  await sleep(4000);
  await fetch(`${RELAY}/rooms/${room}/close?token=${TOKEN}`, { method: "POST" });
  console.log("room closed");
} else {
  console.log("left running: browsers and publishers stay up until this script is killed");
  await sleep(3600_000);
}
process.exit(0);
