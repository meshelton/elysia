// Runs a short game night in a real browser against a deployed site with the
// media server on: join with (fake) camera and mic, add a game feed, mark a
// moment, run a match, stop the night, and wait for the session to be put
// together. Saves a screenshot per step.
//
//   node apps/web/e2e/live.mjs --site https://clips.example.com --email … --password … --shots /some/dir
//
// Chromium's fake devices stand in for the camera, microphone and capture
// card: a moving test pattern with a beep.
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const shots = option("shots", "/tmp/live-shots");
const site = option("site", "http://localhost:5173");
const email = option("email", "admin@example.com");
const password = option("password", "dev-admin-password");
/** How long the night records for, in seconds. */
const seconds = Number(option("seconds", "40"));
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
  });

  await step("04-add-a-game-feed", async () => {
    await page.getByRole("button", { name: "Add a capture card" }).click();
    await page.getByRole("button", { name: "Add this feed" }).click();
    await page.getByRole("list", { name: "Feeds you are sharing" }).getByRole("listitem").first().waitFor({ timeout: 20000 });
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
    await page.getByText("No match in progress").waitFor({ timeout: 15000 });
  });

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
} finally {
  await browser.close();
}

if (problems.length > 0) {
  console.log(`\n${problems.length} problem(s) in the browser console:`);
  for (const problem of [...new Set(problems)]) console.log(`  ${problem}`);
}
console.log(sessionId ? `\nsession: ${site}/sessions/${sessionId}` : "");
