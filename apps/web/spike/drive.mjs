// Drives real Chromium through the recording spike: each participant is its
// own browser that opens the spike page, joins the room, publishes a camera,
// a microphone and a share of its tab, stays a while, and leaves.
//
//   source infra/scripts/spike-env.sh
//   node apps/web/spike/drive.mjs --room night1 --seconds 40 sam:devices alex:clock:fixed rita:clock:fixed:relay
//
// A participant is identity:source[:fixed][:nodtx][:relay].
// - "devices" uses Chromium's fake camera and microphone. Chromium's fake
//   devices also replace the screen share with a test pattern.
// - "clock" generates its own camera and beeps and shares its real tab, all
//   carrying the time (see src/main.ts).
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { chromium } from "playwright-core";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args.splice(i, 2)[1];
};
const room = option("room", `spike-${Date.now().toString(36)}`);
const seconds = Number(option("seconds", "30"));
const out = option("out", "");
const executablePath = option("chromium", "/usr/bin/chromium");
const headless = option("headless", "true") !== "false";
const participants = args.map((spec) => {
  const [identity, source = "devices", ...flags] = spec.split(":");
  return {
    identity,
    source,
    relay: flags.includes("relay"),
    fixed: flags.includes("fixed"),
    nodtx: flags.includes("nodtx"),
  };
});
if (participants.length === 0) throw new Error("name at least one participant, e.g. sam:devices");

const { SPIKE_KEY, API_URL } = process.env;
if (!SPIKE_KEY || !API_URL) throw new Error("source infra/scripts/spike-env.sh first");

const PORT = 5173;
const log = (...parts) => console.error(new Date().toISOString(), ...parts);

// The page is served from localhost, which browsers treat as a secure origin.
const vite = spawn("pnpm", ["exec", "vite", "--port", String(PORT), "--strictPort"], {
  cwd: new URL("..", import.meta.url).pathname,
  stdio: ["ignore", "pipe", "inherit"],
});
await new Promise((resolve, reject) => {
  vite.stdout.on("data", (chunk) => String(chunk).includes("localhost") && resolve());
  vite.on("exit", (code) => reject(new Error(`vite exited with ${code}`)));
});

const browsers = [];
const results = [];
try {
  await Promise.all(
    participants.map(async ({ identity, source, relay, fixed, nodtx }) => {
      const browser = await chromium.launch({
        executablePath,
        headless,
        args: [
          // Fake devices and the fake permission UI are only for "devices"
          // participants: with either one, a screen share is not a real capture.
          ...(source === "devices"
            ? ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"]
            : []),
          "--auto-accept-this-tab-capture",
          "--autoplay-policy=no-user-gesture-required",
          // Keep drawing and capturing when the window is covered by another.
          "--disable-backgrounding-occluded-windows",
          "--disable-renderer-backgrounding",
          "--disable-background-timer-throttling",
        ],
      });
      browsers.push(browser);
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      page.on("console", (message) => message.type() === "error" && log(identity, "console:", message.text()));
      const query = new URLSearchParams({
        api: API_URL,
        key: SPIKE_KEY,
        room,
        identity,
        source,
        auto: "1",
        ...(relay ? { relay: "1" } : {}),
        ...(fixed ? { fixed: "1" } : {}),
        ...(nodtx ? { dtx: "0" } : {}),
      });
      await page.goto(`http://localhost:${PORT}/spike/index.html?${query}`);
      await page.waitForFunction(() => ["published", "failed"].includes(window.spike.state), null, {
        timeout: 90_000,
      });
      const joined = await page.evaluate(() => window.spike);
      const publishedAt = Date.now();
      log(identity, joined.state, joined.error ?? "", JSON.stringify(joined.connection ?? {}));
      results.push({ ...joined, source, relay, fixed, nodtx, publishedAt, page });
    }),
  );

  if (results.some((r) => r.state !== "published")) throw new Error("not everyone published");
  log(`all ${results.length} published in room ${room}; recording for ${seconds}s`);
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));

  for (const result of results) {
    result.sent = await result.page.evaluate(() => window.sendStats());
    log(result.identity, "sent:", JSON.stringify(result.sent));
    await result.page.evaluate(() => window.leave());
    result.leftAt = Date.now();
    delete result.page;
  }
  log("everyone left");
} finally {
  await Promise.all(browsers.map((browser) => browser.close().catch(() => {})));
  vite.kill();
}

const report = { room, seconds, participants: results };
if (out) writeFileSync(out, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
