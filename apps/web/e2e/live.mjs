// Runs a short game night in a real browser against a deployed site with the
// media server on: join with (fake) camera and mic, add a game feed, mark a
// moment, run a match, stop the night, and wait for the session to be put
// together. Saves a screenshot per step.
//
//   node apps/web/e2e/live.mjs --site https://clips.example.com --email … --password … --shots /some/dir
//
// It drives the page and asks the API, so it is the same night on LiveKit
// and on the relay. `--backend relay` (or `livekit`) makes it fail unless
// that is the backend the site really runs (`support/backend.mjs`).
//
// Chromium's fake devices stand in for the camera, microphone and capture
// card: a moving test pattern with a beep.
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { wantedBackend, watchBackend } from "./support/backend.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const shots = option("shots", "/tmp/live-shots");
const site = option("site", "http://localhost:5173");
const email = option("email", "admin@example.com");
const password = option("password", "dev-admin-password");
/** How long the night records for, in seconds. */
const seconds = Number(option("seconds", "40"));
/** How many game feeds to publish (1 or 2). */
const feeds = Number(option("feeds", "1"));
/**
 * `--match-cut`: the site runs the match workflow on the relay
 * (`MATCH_WORKFLOW=on`, D46). The ended match must then be playable from the
 * room page within a minute, and from the session page before the night is
 * assembled.
 */
const matchCut = args.includes("--match-cut");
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
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let sessionId;
let matchEndedAt = 0;
try {
  await step("01-sign-in", async () => {
    await page.goto(`${site}/`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: /sign in/i }).click();
    await page.getByRole("heading", { name: "Sessions" }).waitFor();
  });

  await step("02-live-page-is-on", async () => {
    await page.getByRole("link", { name: "Live" }).click();
    await page.getByRole("button", { name: "Join" }).waitFor({ timeout: 30000 });
    const status = await api("/api/live");
    if (!status.body?.available) throw new Error(`the live room reports itself off: ${JSON.stringify(status)}`);
  });

  await step("03-join", async () => {
    await page.getByRole("button", { name: "Join" }).click();
    await page.getByRole("button", { name: "Clip that!" }).waitFor({ timeout: 30000 });
    // In the room, with our own camera on the page and playing.
    await page.getByRole("list", { name: "People in the room" }).getByRole("listitem").first().waitFor();
    await page.waitForFunction(
      () => [...document.querySelectorAll(".live-strip video")].some((v) => v.videoWidth > 0 && !v.paused),
      null,
      { timeout: 20000 },
    );
    return room.check(backend);
  });

  await step("04-add-a-game-feed", async () => {
    await page.getByRole("button", { name: "Add a capture card" }).click();
    await page.getByRole("button", { name: "Add this feed" }).click();
    const shared = page.getByRole("list", { name: "Feeds you are sharing" }).getByRole("listitem");
    await shared.first().waitFor({ timeout: 20000 });
    // --feeds 2: a second game feed, as in a game where each player has a point of view.
    if (feeds >= 2) {
      await page.getByRole("button", { name: "Add a capture card" }).click();
      await page.getByLabel("Label").fill("Player 2");
      await page.getByRole("button", { name: "Add this feed" }).click();
      await shared.nth(1).waitFor({ timeout: 20000 });
    }
  });

  await step("05-recording-starts", async () => {
    await page.getByText("Recording", { exact: true }).waitFor({ timeout: 45000 });
    const status = await api("/api/live");
    sessionId = status.body.session.id;
    return `session ${sessionId}`;
  });

  await step("06-match-and-marker", async () => {
    await wait(6000);
    await page.getByRole("button", { name: "New match" }).click();
    await page.getByRole("button", { name: "End match" }).waitFor({ timeout: 15000 });
    await wait(5000);
    await page.getByRole("button", { name: "Clip that!" }).click();
    await wait(5000);
    await page.getByRole("button", { name: "End match" }).click();
    matchEndedAt = Date.now();
    await page.getByText("No match in progress").waitFor({ timeout: 15000 });
  });

  /** Plays the first match's cut from a list of them, and says how its picture came out. */
  const playCut = async (list) => {
    await list.getByRole("button", { name: "Play Match 1" }).click();
    const video = page.getByLabel("Match 1, cut during the night");
    await video.waitFor({ timeout: 10000 });
    await page.waitForFunction(
      () => {
        const v = [...document.querySelectorAll("video")].find((v) => v.getAttribute("aria-label") === "Match 1, cut during the night");
        return v && v.videoWidth > 0 && v.currentTime > 1;
      },
      null,
      { timeout: 30000 },
    );
    return video.evaluate((v) => `${v.videoWidth}x${v.videoHeight}, ${v.duration.toFixed(1)} s long, playing at ${v.currentTime.toFixed(1)} s`);
  };

  if (matchCut) {
    await step("06b-match-cut-on-the-room-page", async () => {
      const list = page.getByRole("region", { name: "Tonight's matches" });
      await list.getByRole("button", { name: "Play Match 1" }).waitFor({ timeout: 60000 });
      const seconds = ((Date.now() - matchEndedAt) / 1000).toFixed(1);
      const played = await playCut(list);
      await list.getByRole("button", { name: "Close Match 1" }).click();
      return `playable ${seconds} s after End match: ${played}`;
    });
  }

  await step("07-record-a-while", async () => {
    await wait(Math.max(0, seconds - 20) * 1000);
    const detail = await api(`/api/sessions/${sessionId}`);
    return `markers ${detail.body?.markers?.length}, matches ${detail.body?.matches?.length}`;
  });

  await step("08-stop-for-the-night", async () => {
    await page.getByRole("button", { name: "Stop for the night" }).click();
    await page.locator('[role=dialog], [role=alertdialog]').getByRole("button", { name: "Stop for the night" }).click();
    await page.getByText(/being put together/).waitFor({ timeout: 30000 });
  });

  if (matchCut) {
    await step("08b-match-cut-on-the-session-page", async () => {
      await page.goto(`${site}/sessions/${sessionId}`);
      const list = page.getByRole("region", { name: "Matches so far" });
      await list.waitFor({ timeout: 15000 });
      const status = (await api(`/api/sessions/${sessionId}`)).body?.status;
      return `while the session is ${status}: ${await playCut(list)}`;
    });
  }

  await step("09-session-is-put-together", async () => {
    const started = Date.now();
    for (;;) {
      const detail = await api(`/api/sessions/${sessionId}`);
      if (detail.body?.status === "ready") {
        const tracks = detail.body.tracks.map(
          (t) => `${t.kind}:${t.label}@${t.offset.toFixed(1)}s ${t.width ?? "-"}x${t.height ?? "-"}${t.previewUrl ? " preview" : ""}`,
        );
        return `ready after ${Math.round((Date.now() - started) / 1000)}s, ${detail.body.duration.toFixed(1)}s long; ${tracks.join("; ")}; markers ${detail.body.markers.length}; matches ${detail.body.matches.length}`;
      }
      if (Date.now() - started > 300000) throw new Error(`still ${detail.body?.status ?? detail.status} after five minutes`);
      await wait(5000);
    }
  });

  await step("10-watch-it", async () => {
    await page.goto(`${site}/sessions/${sessionId}`);
    // Nothing was recorded in the first second, so at 0:00 every video is
    // hidden. Play, and check the pictures show up and move.
    await page.locator("video").first().waitFor({ state: "attached", timeout: 30000 });
    await page.getByRole("group", { name: "Playback" }).waitFor();
    await page.keyboard.press("Space");
    await page.waitForFunction(
      () => [...document.querySelectorAll("video")].filter((v) => v.currentTime > 1 && v.videoWidth > 0).length >= 2,
      null,
      { timeout: 30000 },
    );
    return page.evaluate(() =>
      [...document.querySelectorAll("video")].map((v) => `${v.videoWidth}x${v.videoHeight}@${v.currentTime.toFixed(1)}s`).join(", "),
    );
  });

  await step("11-clip-from-the-recordings", async () => {
    // A clip around the marker, straight from the real recordings: the game
    // feed with the camera over it and every sound track.
    const result = await page.evaluate(async (id) => {
      const get = async (path) => (await fetch(path, { credentials: "include" })).json();
      const detail = await get(`/api/sessions/${id}`);
      const game = detail.tracks.find((t) => t.kind === "game" && t.width);
      const cam = detail.tracks.find((t) => t.kind === "camera");
      const at = detail.markers[0]?.at ?? detail.duration / 2;
      const response = await fetch(`/api/sessions/${id}/clips`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "From the live night",
          start: Math.max(0, at - 4),
          end: Math.min(detail.duration, at + 3),
          layout: {
            gameTrackId: game.trackId,
            cams: [{ trackId: cam.trackId, x: 0.02, y: 0.7, w: 0.2 }],
            audioTrackIds: detail.tracks.filter((t) => t.hasAudio).map((t) => t.trackId),
          },
        }),
      });
      if (!response.ok) return { error: `create answered ${response.status}` };
      const clip = await response.json();
      const started = Date.now();
      for (;;) {
        const now = await get(`/api/clips/${clip.id}`);
        if (now.status !== "rendering") return { status: now.status, failure: now.failure, seconds: (Date.now() - started) / 1000, url: now.url };
        if (Date.now() - started > 120000) return { error: "still rendering after two minutes" };
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }, sessionId);
    if (result.status !== "ready") throw new Error(JSON.stringify(result));
    return `ready in ${result.seconds.toFixed(1)}s`;
  });

  if (feeds >= 2) {
    await step("12-side-by-side-from-the-page", async () => {
      await page.goto(`${site}/sessions/${sessionId}`);
      await page.getByRole("button", { name: "Side by side" }).click();
      await page.waitForTimeout(1500);
      await page.screenshot({ path: `${shots}/12a-side-by-side-stage.png` });
      await page.keyboard.press("i");
      for (let i = 0; i < 4; i++) await page.getByRole("button", { name: "Forward 1 second" }).click();
      await page.keyboard.press("o");
      await page.getByLabel("Clip title").fill("Both views");
      await page.getByRole("button", { name: "Make clip" }).last().click();
      const row = page.locator("li").filter({ hasText: "Both views" }).last();
      await row.getByText(/ready|download/i).first().waitFor({ timeout: 90000 });
      const detail = await api(`/api/sessions/${sessionId}`);
      const clips = await api(`/api/sessions/${sessionId}/clips`);
      return `tracks ${detail.body.tracks.filter((t) => t.kind === "game" && t.width).length} game feeds; clips ${clips.body?.length ?? "?"}`;
    });
  }
} finally {
  await browser.close();
}

if (problems.length > 0) {
  console.log(`\n${problems.length} problem(s) in the browser console:`);
  for (const problem of [...new Set(problems)]) console.log(`  ${problem}`);
}
console.log(sessionId ? `\nsession: ${site}/sessions/${sessionId}` : "");
