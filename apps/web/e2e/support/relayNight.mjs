// What `relay-hard.mjs` drives a night on the relay with: pages in real
// Chromium, the API as the signed-in person, the relay through its signed
// commands, and Docker for the relay's container. Everything is on this
// machine, as `scripts/dev-services.sh up` and `relay` set it up; the
// relay's secret and address come from `.env.dev`.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { RELAY_SIGNATURE_HEADER, signRelayRequest } from "@smash-clips/core";
import { chromium } from "playwright-core";

const root = new URL("../../../../", import.meta.url).pathname;
const env = Object.fromEntries(
  readFileSync(`${root}.env.dev`, "utf8")
    .split("\n")
    .filter((line) => line.includes("="))
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
);
export const SITE = env.BASE_URL ?? "http://localhost:5173";
export const RELAY = env.RELAY_INTERNAL_URL ?? "http://127.0.0.1:8787";
export const RELAY_CONTAINER = process.env.RELAY_DEV_NAME ?? "sc-relay-dev";

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clock = () => new Date().toISOString().slice(11, 23);
export const say = (text) => console.log(`${clock()}  ${text}`);
let failed = 0;
export const check = (what, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${clock()}  ${ok ? "ok  " : "FAIL"} ${what}${detail ? `: ${detail}` : ""}`);
  return ok;
};
export const failures = () => failed;
/** Asks again until the answer is truthy, or gives false after `seconds`. */
export const until = async (test, seconds = 30, every = 500) => {
  const started = Date.now();
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() - started > seconds * 1000) return false;
    await wait(every);
  }
};

// ---- the browser --------------------------------------------------------------------

/** Chromium with fake devices. `extra` adds flags, e.g. more fake cameras or a screen to share. */
export const launch = (extra = []) =>
  chromium.launch({
    executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", ...extra],
  });

/**
 * Runs in the page before anything else: notes the page's sockets to the
 * relay, and lets the test close the newest one or keep new ones from
 * opening (a blocked socket goes to a port nobody listens on, as a relay
 * that is away would look).
 */
const socketControl = () => {
  const Real = window.WebSocket;
  window.__sockets = [];
  window.__blockSockets = false;
  window.WebSocket = class extends Real {
    constructor(url, protocols) {
      const signal = String(url).includes("/v1/signal");
      super(signal && window.__blockSockets ? "ws://127.0.0.1:9/blocked" : url, protocols);
      if (signal) window.__sockets.push(this);
    }
  };
};
export const dropSocket = (page) => page.evaluate(() => window.__sockets.at(-1).close());
export const blockSockets = (page, blocked) => page.evaluate((b) => (window.__blockSockets = b), blocked);

/** A page, with what it sent and received on its sockets to the relay. */
export const newPage = async (browser) => {
  const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  const page = await context.newPage();
  await page.addInitScript(socketControl);
  const sockets = [];
  page.on("websocket", (socket) => {
    if (!socket.url().includes("/v1/signal")) return;
    const entry = { sent: [], received: [] };
    sockets.push(entry);
    socket.on("framesent", (frame) => entry.sent.push(String(frame.payload)));
    socket.on("framereceived", (frame) => entry.received.push(String(frame.payload)));
  });
  page.relay = {
    sockets,
    requests: (method) => sockets.flatMap((s) => s.sent).filter((frame) => frame.includes(`"method":"${method}"`)),
    notifications: (event) => sockets.flatMap((s) => s.received).filter((frame) => frame.includes(`"event":"${event}"`)),
    answers: () => sockets.flatMap((s) => s.received).filter((frame) => frame.includes('"type":"response"')),
  };
  return page;
};

export const signIn = async (page, email = env.BOOTSTRAP_ADMIN_EMAIL, password = env.BOOTSTRAP_ADMIN_PASSWORD) => {
  await page.goto(`${SITE}/`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.getByRole("heading", { name: "Sessions" }).waitFor();
};
/** Calls the API as the page's signed-in person. */
export const call = (page, path, method = "GET", body) =>
  page.evaluate(
    async ([p, m, b]) => {
      const response = await fetch(p, { method: m, credentials: "include", ...(b ? { headers: { "content-type": "application/json" }, body: JSON.stringify(b) } : {}) });
      const text = await response.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { status: response.status, body: json };
    },
    [path, method, body],
  );
/** A second person: the admin invites, the member signs up. */
export const invite = async (admin, member, name) => {
  const made = await call(admin, "/api/admin/invites", "POST", { role: "member" });
  await member.goto(made.body.url);
  await member.getByLabel(/name/i).fill(name);
  await member.getByLabel(/email/i).fill(`${name.toLowerCase().replace(/\W+/g, "-")}-${Date.now()}@example.com`);
  await member.getByLabel(/password/i).first().fill("a-long-enough-password");
  await member.getByRole("button", { name: /sign up|create/i }).click();
  await member.getByRole("heading", { name: "Sessions" }).waitFor();
};
export const join = async (page) => {
  await page.goto(`${SITE}/live`);
  await joinAgain(page);
};
/** Presses Join on a page that is already on the Live page (after a reload, or after being told the connection was lost). */
export const joinAgain = async (page) => {
  await page.getByRole("button", { name: "Join" }).click({ timeout: 30000 });
  await page.getByRole("button", { name: "Clip that!" }).waitFor({ timeout: 30000 });
};
export const peopleNames = (page) =>
  page.getByRole("list", { name: "People in the room" }).getByRole("listitem").allInnerTexts().then((texts) => texts.map((text) => text.split("\n")[0]));
/** Videos on a page that are really showing moving pictures. */
export const pictures = (page) => page.evaluate(() => [...document.querySelectorAll("video")].filter((v) => v.videoWidth > 0 && !v.paused).length);
/** How many frames each video on the page has decoded so far. */
export const framesDecoded = (page) => page.evaluate(() => [...document.querySelectorAll("video")].map((v) => v.getVideoPlaybackQuality().totalVideoFrames));
export const stopNight = async (page) => {
  await page.getByRole("button", { name: "Stop for the night" }).click();
  await page.locator("[role=dialog], [role=alertdialog]").getByRole("button", { name: "Stop for the night" }).click();
};
export const liveSession = async (page) => (await call(page, "/api/live")).body?.session?.id;
export const session = async (page, id) => (await call(page, `/api/sessions/${id}`)).body;
export const waitReady = async (page, id, seconds = 300) => {
  const started = Date.now();
  for (;;) {
    const detail = await session(page, id);
    if (detail?.status === "ready") return { detail, after: Math.round((Date.now() - started) / 1000) };
    if (Date.now() - started > seconds * 1000) throw new Error(`session ${id} is still ${detail?.status} after ${seconds} s`);
    await wait(3000);
  }
};
export const tracksOf = (detail) => detail.tracks.map((t) => `${t.kind}:${t.label}@${t.offset.toFixed(1)}s${t.width ? ` ${t.width}x${t.height}` : ""}`).join("; ");

// ---- the relay ------------------------------------------------------------------------

/** A signed command to the relay, as the API sends them. */
export const relay = async (method, path) => {
  const signature = await signRelayRequest(env.RELAY_SECRET, { direction: "command", method, path, body: "" }, Date.now());
  const response = await fetch(`${RELAY}${path}`, { method, headers: { [RELAY_SIGNATURE_HEADER]: signature } });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: response.status, body };
};
/** The room's live tracks on the relay, as short names: `<peer>:<source>:<track>`. */
export const tracksAt = async (room) => {
  const state = await relay("GET", `/v1/rooms/${room}`);
  return state.body?.tracks ? state.body.tracks.map((t) => `${t.track.peerId.slice(0, 8)}:${t.track.source}:${t.track.id.slice(0, 8)}`).sort() : [`status ${state.status}`];
};
/** The relay's own counters. Needs the relay started with `RELAY_DEBUG=1`. */
export const relayStats = async () => {
  const stats = await relay("GET", "/v1/debug/stats");
  if (stats.status !== 200) throw new Error(`the relay answered ${stats.status} to /v1/debug/stats: start it with RELAY_DEBUG=1 in front of scripts/dev-services.sh relay`);
  return stats.body;
};
/** How many packets of each of a room's tracks the relay has logged. */
export const packetsOf = async (room) =>
  Object.fromEntries(((await relayStats()).rooms.find((r) => r.room === room)?.tracks ?? []).map((t) => [`${t.source}:${t.id.slice(0, 8)}`, t.packets]));
export const relayHealth = async () => {
  try {
    return await (await fetch(`${RELAY}/v1/health`)).json();
  } catch {
    return undefined;
  }
};
export const docker = (...args) => execFileSync("docker", ["--context", "default", ...args], { stdio: ["ignore", "pipe", "pipe"] }).toString();
/** Every key under a prefix of the dev bucket, asked of MinIO's own client inside its container. */
export const bucketKeys = (prefix) =>
  docker("exec", "smash-clips-dev-minio", "sh", "-c", `mc alias set l http://127.0.0.1:9000 '${env.S3_ACCESS_KEY}' '${env.S3_SECRET_KEY}' >/dev/null && mc ls -r 'l/${env.S3_BUCKET}/${prefix}'`)
    .split("\n")
    .map((line) => line.trim().split(/\s+/).at(-1))
    .filter(Boolean);
