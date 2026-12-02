// "Go live with OBS", end to end, with ffmpeg standing in for OBS and this
// script standing in for the desktop companion: a person in a real browser
// asks for a link, the code in it is traded in the way the companion does,
// ffmpeg streams to the WHIP address that comes back, the feed shows up in
// the room as a game feed (not as a person), is recorded, and ends up in the
// night's session. Saves a screenshot per step.
//
//   node apps/web/e2e/obs-feed.mjs --site https://clips.example.com --email … --password … --shots /some/dir
//
// Needs ffmpeg 8 or newer (for its WHIP output) and the media server on.
//
// It drives the page, asks the API and streams to whatever WHIP address the
// API hands out, so it is the same on LiveKit and on the relay. `--backend
// relay` (or `livekit`) makes it fail unless that is the backend the site
// really runs (`support/backend.mjs`).
//
// The one thing not exercised is the browser really starting the companion:
// that needs the companion installed, and a headless Chromium that is given
// a `smashclips://` link waits for an answer to a prompt nobody can see, and
// passes no more clicks to the page. So the page's `window.open` is replaced
// with one that only notes the link, and the script checks that the page
// opened the right link in its hidden frame.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { wantedBackend, watchBackend } from "./support/backend.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const shots = option("shots", "/tmp/obs-feed-shots");
const site = option("site", "http://localhost:5173");
const email = option("email", "admin@example.com");
const password = option("password", "dev-admin-password");
/** How long OBS streams for, in seconds. */
const seconds = Number(option("seconds", "30"));
const label = option("label", "Factorio");
const backend = wantedBackend(args);
mkdirSync(shots, { recursive: true });

const browser = await chromium.launch({
  executablePath: option("chromium", "/usr/bin/chromium"),
  args: [
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
  ],
});
const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
const page = await context.newPage();
await page.addInitScript(() => {
  window.openedLinks = [];
  window.open = (url, target) => {
    window.openedLinks.push({ url: String(url), target });
    return null;
  };
});
const problems = [];
page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));
page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
const room = watchBackend(page);
const step = async (name, run) => {
  try {
    const note = await run();
    await page.screenshot({ path: `${shots}/${name}.png` });
    console.log(`ok   ${name}${note ? `: ${note}` : ""}`);
  } catch (error) {
    await page.screenshot({ path: `${shots}/${name}-FAILED.png` }).catch(() => {});
    console.log(`FAIL ${name}: ${String(error).split("\n")[0]}`);
    throw error;
  }
};
/** Calls the API as the signed-in user, from inside the page. */
const api = (path) =>
  page.evaluate(async (p) => {
    const response = await fetch(p, { credentials: "include" });
    return { status: response.status, body: response.ok ? await response.json() : undefined };
  }, path);
/** Calls the API as the companion does: from outside the browser, with no cookie. */
const companion = async (method, path, { body, token } = {}) => {
  const response = await fetch(`${feedSite ?? site}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text && response.ok ? JSON.parse(text) : undefined };
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const people = () => page.getByRole("list", { name: "People in the room" }).getByRole("listitem");

let sessionId;
/** The site and code from the link, as the companion reads them. */
let feedSite;
let code;
/** What trading the code in gave: where to stream, and the feed token. */
let feed;
let obs;
let obsLog = "";
try {
  await step("01-sign-in", async () => {
    await page.goto(`${site}/`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: /sign in/i }).click();
    await page.getByRole("heading", { name: "Sessions" }).waitFor();
  });

  await step("02-join", async () => {
    await page.getByRole("link", { name: "Live" }).click();
    await page.getByRole("button", { name: "Join" }).click({ timeout: 30000 });
    await page.getByRole("button", { name: "Clip that!" }).waitFor({ timeout: 30000 });
    await people().first().waitFor();
    return `${await people().count()} person in the room; ${room.check(backend)}`;
  });

  await step("03-go-live-with-obs", async () => {
    await page.getByRole("button", { name: "Go live with OBS" }).click();
    await page.getByLabel("Label").fill(label);
    await page.getByRole("button", { name: "Open OBS" }).click();
    // The page opens the link by itself and offers it again in case nothing opened.
    const again = page.getByRole("link", { name: "Open the companion again" });
    await again.waitFor({ timeout: 15000 });
    const link = new URL(await again.getAttribute("href"));
    if (link.protocol !== "smashclips:" || link.hostname !== "feed") throw new Error(`not a companion link: ${link}`);
    feedSite = link.searchParams.get("site");
    code = link.searchParams.get("code");
    // The page opened that same link by itself, in its hidden frame and not
    // in its own window: leaving the page would leave the room.
    const opened = await page.evaluate(() => window.openedLinks);
    const frame = await page.locator("iframe[hidden]").getAttribute("name");
    if (opened.length !== 1 || opened[0].url !== link.href || opened[0].target !== frame) {
      throw new Error(`the page opened ${JSON.stringify(opened)}, not the link in frame "${frame}"`);
    }
    return `link for ${feedSite}, code of ${code.length} characters, opened in the hidden frame`;
  });

  await step("04-the-companion-trades-the-code-in", async () => {
    const claimed = await companion("POST", "/api/companion/feeds", { body: { code } });
    if (claimed.status !== 200) throw new Error(`claim answered ${claimed.status}`);
    feed = claimed.body;
    if (feed.label !== label) throw new Error(`the feed is called ${feed.label}`);
    const second = await companion("POST", "/api/companion/feeds", { body: { code } });
    if (second.status !== 401) throw new Error(`a second trade-in answered ${second.status}, not 401`);
    const forged = await companion("GET", "/api/companion/feed", { token: `${feed.feedToken}x` });
    if (forged.status !== 401) throw new Error(`a changed token answered ${forged.status}, not 401`);
    const status = await companion("GET", "/api/companion/feed", { token: feed.feedToken });
    if (status.body?.state !== "live") throw new Error(`status before streaming: ${JSON.stringify(status)}`);
    // On the relay the stream goes to the relay's own WHIP endpoint, with a token of the relay's as the key.
    if (room.backend() === "relay" && new URL(feed.whipUrl).pathname !== "/v1/whip") {
      throw new Error(`the relay's WHIP address is ${feed.whipUrl}, not …/v1/whip`);
    }
    return `owner ${feed.ownerName}, WHIP ${feed.whipUrl}, ${feed.videoBitrateKbps} kbit/s at ${feed.fps} fps; a second trade-in and a changed token are refused; status live`;
  });

  await step("05-obs-streams", async () => {
    // What OBS sends: H.264 without B-frames and stereo Opus, to the WHIP
    // address with the stream key as the bearer token.
    obs = spawn(
      option("ffmpeg", "ffmpeg"),
      [
        "-hide_banner", "-loglevel", "warning", "-re",
        "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30",
        "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000",
        "-c:v", "libx264", "-profile:v", "baseline", "-bf", "0", "-g", "60", "-pix_fmt", "yuv420p", "-b:v", "3000k",
        "-c:a", "libopus", "-ac", "2", "-b:a", "128k",
        "-f", "whip", "-authorization", feed.streamKey, feed.whipUrl,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    obs.stderr.on("data", (chunk) => (obsLog += chunk));
    obs.on("exit", (exitCode) => (obs.exited = exitCode ?? "killed"));
    // The feed arrives as a game feed of ours…
    const mine = page.getByRole("list", { name: "Feeds you are sharing" }).getByRole("listitem");
    await mine.filter({ hasText: `${label} (yours)` }).waitFor({ timeout: 30000 });
    // …and not as a second person.
    const count = await people().count();
    if (count !== 1) throw new Error(`${count} people in the room; the feed must not be one of them`);
    return `"${await mine.first().innerText()}"; still ${count} person in the room`;
  });

  await step("06-watch-the-feed", async () => {
    await page.getByLabel("Watch").selectOption({ label: `${label} (yours)` });
    await page.waitForFunction(
      () => {
        const video = document.querySelector(".live-stage video");
        return video && video.videoWidth > 0 && video.currentTime > 0.5;
      },
      null,
      { timeout: 30000 },
    );
    return page.evaluate(() => {
      const video = document.querySelector(".live-stage video");
      return `${video.videoWidth}x${video.videoHeight}`;
    });
  });

  await step("07-recording", async () => {
    await page.getByText("Recording", { exact: true }).waitFor({ timeout: 45000 });
    const status = await api("/api/live");
    sessionId = status.body.session.id;
    await wait(seconds * 1000);
    if (obs.exited !== undefined) throw new Error(`ffmpeg stopped by itself (${obs.exited}): ${obsLog.slice(-400)}`);
    const state = (await companion("GET", "/api/companion/feed", { token: feed.feedToken })).body?.state;
    if (state !== "live") throw new Error(`status during the night: ${state}`);
    return `session ${sessionId}; streamed ${seconds}s; status live`;
  });

  // The relay only (D45): a second feed, stopped from the companion while the
  // night goes on. It leaves the room, and its stream key is then refused, so
  // an OBS that was left running cannot put it back.
  if (room.backend() === "relay") {
    await step("07b-a-feed-stopped-from-the-companion", async () => {
      const second = "Second screen";
      const link = await page.evaluate(async (wanted) => {
        const response = await fetch("/api/live/obs-feeds", {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ label: wanted }),
        });
        return (await response.json()).link;
      }, second);
      const claimed = await companion("POST", "/api/companion/feeds", { body: { code: new URL(link).searchParams.get("code") } });
      if (claimed.status !== 200) throw new Error(`the second claim answered ${claimed.status}`);
      const other = claimed.body;
      const stream = spawn(
        option("ffmpeg", "ffmpeg"),
        [
          "-hide_banner", "-loglevel", "warning", "-re",
          "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30",
          "-c:v", "libx264", "-profile:v", "baseline", "-bf", "0", "-g", "30", "-pix_fmt", "yuv420p", "-b:v", "800k",
          "-f", "whip", "-authorization", other.streamKey, other.whipUrl,
        ],
        { stdio: "ignore" },
      );
      try {
        const mine = page.getByRole("list", { name: "Feeds you are sharing" }).getByRole("listitem").filter({ hasText: `${second} (yours)` });
        await mine.waitFor({ timeout: 30000 });
        const stopped = await companion("DELETE", "/api/companion/feed", { token: other.feedToken });
        if (stopped.status !== 204) throw new Error(`stopping the second feed answered ${stopped.status}`);
        await mine.waitFor({ state: "detached", timeout: 15000 });
        // What OBS would send if it tried again with the key it still has.
        const again = await fetch(other.whipUrl, {
          method: "POST",
          headers: { authorization: `Bearer ${other.streamKey}`, "content-type": "application/sdp" },
          body: "v=0\r\n",
        });
        if (again.status !== 403) throw new Error(`the stopped feed's key answered ${again.status}, not 403`);
        // The first feed is untouched.
        const state = (await companion("GET", "/api/companion/feed", { token: feed.feedToken })).body?.state;
        if (state !== "live" || obs.exited !== undefined) throw new Error(`the first feed after the second was stopped: ${state}, ffmpeg ${obs.exited}`);
        return `"${second}" left the room; its key is refused with ${again.status}; "${label}" is still live`;
      } finally {
        stream.kill("SIGKILL");
      }
    });
  }

  await step("08-stop-for-the-night", async () => {
    await page.getByRole("button", { name: "Stop for the night" }).click();
    await page.locator('[role=dialog], [role=alertdialog]').getByRole("button", { name: "Stop for the night" }).click();
    await page.getByText(/being put together/).waitFor({ timeout: 30000 });
    // What the companion sees on its next look: the night is over, stop OBS.
    const status = await companion("GET", "/api/companion/feed", { token: feed.feedToken });
    if (status.body?.state !== "ended") throw new Error(`status after the end: ${JSON.stringify(status)}`);
    obs.kill("SIGINT");
    // Telling the server about a feed that is already gone is fine.
    const stopped = await companion("DELETE", "/api/companion/feed", { token: feed.feedToken });
    if (stopped.status !== 204) throw new Error(`stopping the feed answered ${stopped.status}`);
    return "status ended; stop answered 204";
  });

  await step("09-session-is-put-together", async () => {
    const started = Date.now();
    for (;;) {
      const detail = await api(`/api/sessions/${sessionId}`);
      if (detail.body?.status === "ready") {
        const tracks = detail.body.tracks;
        const game = tracks.find((t) => t.kind === "game" && t.label === label);
        const sound = tracks.find((t) => t.kind === "game" && t.label === `${label} audio`);
        if (!game?.width || !game.previewUrl) throw new Error(`no playable game track "${label}": ${JSON.stringify(tracks)}`);
        if (!sound?.hasAudio) throw new Error(`no sound track "${label} audio": ${JSON.stringify(tracks)}`);
        const list = tracks.map(
          (t) => `${t.kind}:${t.label}@${t.offset.toFixed(1)}s ${t.width ?? "-"}x${t.height ?? "-"}${t.hasAudio ? " sound" : ""}`,
        );
        return `ready after ${Math.round((Date.now() - started) / 1000)}s, ${detail.body.duration.toFixed(1)}s long; ${list.join("; ")}`;
      }
      if (Date.now() - started > 300000) throw new Error(`still ${detail.body?.status ?? detail.status} after five minutes`);
      await wait(5000);
    }
  });

  await step("10-watch-the-recording", async () => {
    await page.goto(`${site}/sessions/${sessionId}`);
    await page.locator("video").first().waitFor({ state: "attached", timeout: 30000 });
    await page.getByRole("group", { name: "Playback" }).waitFor();
    await page.keyboard.press("Space");
    // The feed from OBS is the 1280x720 picture; the webcam is Chromium's own.
    await page.waitForFunction(
      () => [...document.querySelectorAll("video")].some((v) => v.currentTime > 2 && v.videoWidth === 1280),
      null,
      { timeout: 30000 },
    );
    return page.evaluate(() =>
      [...document.querySelectorAll("video")].map((v) => `${v.videoWidth}x${v.videoHeight}@${v.currentTime.toFixed(1)}s`).join(", "),
    );
  });
} finally {
  if (obs && obs.exited === undefined) obs.kill("SIGKILL");
  await browser.close();
}

if (problems.length > 0) {
  console.log(`\n${problems.length} problem(s) in the browser console:`);
  for (const problem of [...new Set(problems)]) console.log(`  ${problem}`);
}
console.log(sessionId ? `\nsession: ${site}/sessions/${sessionId}` : "");
