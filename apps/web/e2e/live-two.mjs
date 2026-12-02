// Two people in the live room, in two real browsers, against a site with the
// media server on (locally: `scripts/dev-services.sh live` for LiveKit).
// Checks what one person cannot: that the other's camera arrives, that a
// game feed is only received once picked, and that stopping the night
// closes the room for both.
//
//   node apps/web/e2e/live-two.mjs --site … --email … --password … --shots /some/dir
//
// It drives the page and asks the API, so it is the same on LiveKit and on
// the relay. `--backend relay` (or `livekit`) makes it fail unless that is
// the backend the site really runs (`support/backend.mjs`).
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { wantedBackend, watchBackend } from "./support/backend.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const shots = option("shots", "/tmp/live-two-shots");
const site = option("site", "http://localhost:5173");
const email = option("email", "admin@example.com");
const password = option("password", "dev-admin-password");
const backend = wantedBackend(args);
mkdirSync(shots, { recursive: true });

const launch = () =>
  chromium.launch({
    executablePath: option("chromium", "/usr/bin/chromium"),
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
  });
const browsers = [await launch(), await launch()];
const [admin, member] = await Promise.all(
  browsers.map(async (browser) => (await browser.newContext({ viewport: { width: 1400, height: 1000 } })).newPage()),
);
const rooms = [watchBackend(admin), watchBackend(member)];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const step = async (name, run) => {
  try {
    const note = await run();
    await admin.screenshot({ path: `${shots}/${name}-admin.png` });
    await member.screenshot({ path: `${shots}/${name}-member.png` });
    console.log(`ok   ${name}${note ? `: ${note}` : ""}`);
  } catch (error) {
    await admin.screenshot({ path: `${shots}/${name}-admin-FAILED.png` }).catch(() => {});
    await member.screenshot({ path: `${shots}/${name}-member-FAILED.png` }).catch(() => {});
    console.log(`FAIL ${name}: ${String(error).split("\n")[0]}`);
    throw error;
  }
};
/** Videos on a page that are really showing moving pictures. */
const livePictures = (page) =>
  page.evaluate(() => [...document.querySelectorAll("video")].filter((v) => v.videoWidth > 0 && !v.paused).length);
const joinRoom = async (page) => {
  await page.goto(`${site}/live`);
  await page.getByRole("button", { name: "Join" }).click();
  await page.getByRole("button", { name: "Clip that!" }).waitFor({ timeout: 30000 });
};

try {
  await step("01-admin-signs-in-and-invites", async () => {
    await admin.goto(`${site}/`);
    await admin.getByLabel("Email").fill(email);
    await admin.getByLabel("Password").fill(password);
    await admin.getByRole("button", { name: /sign in/i }).click();
    await admin.getByRole("heading", { name: "Sessions" }).waitFor();
    const invite = await admin.evaluate(async () => {
      const response = await fetch("/api/admin/invites", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: "member" }),
      });
      return (await response.json()).url;
    });
    await member.goto(invite);
    await member.getByLabel(/name/i).fill("Second Player");
    await member.getByLabel(/email/i).fill(`second-${Date.now()}@example.com`);
    await member.getByLabel(/password/i).first().fill("a-long-enough-password");
    await member.getByRole("button", { name: /sign up|create/i }).click();
    await member.getByRole("heading", { name: "Sessions" }).waitFor();
  });

  await step("02-both-join", async () => {
    await joinRoom(admin);
    await joinRoom(member);
    const people = admin.getByRole("list", { name: "People in the room" }).getByRole("listitem");
    await people.nth(1).waitFor({ timeout: 20000 });
    const seen = rooms.map((room) => room.check(backend));
    return `admin sees ${await people.count()} people; ${seen[0]}`;
  });

  await step("03-each-sees-the-other's-camera", async () => {
    await wait(4000);
    const counts = [await livePictures(admin), await livePictures(member)];
    if (counts.some((n) => n < 2)) throw new Error(`moving pictures: admin ${counts[0]}, member ${counts[1]}; expected 2 each`);
    return `moving pictures: admin ${counts[0]}, member ${counts[1]}`;
  });

  await step("04-game-feed-arrives-only-when-picked", async () => {
    await admin.getByRole("button", { name: "Add a capture card" }).click();
    await admin.getByRole("button", { name: "Add this feed" }).click();
    const picker = member.getByLabel("Watch");
    // The member's picker learns of the feed, but nothing is received yet.
    await member.waitForFunction(() => document.querySelector("section[aria-label=Game] select")?.options.length > 1, null, {
      timeout: 20000,
    });
    await wait(3000);
    const before = await livePictures(member);
    const options = await picker.locator("option").allInnerTexts();
    await picker.selectOption({ index: 1 });
    await member.waitForFunction(
      (n) => [...document.querySelectorAll("video")].filter((v) => v.videoWidth > 0 && !v.paused).length > n,
      before,
      { timeout: 20000 },
    );
    return `options: ${options.join(" | ")}; pictures before picking ${before}, after ${await livePictures(member)}`;
  });

  await step("05-member-cannot-stop-the-night", async () => {
    if ((await member.getByRole("button", { name: "Stop for the night" }).count()) !== 0) {
      throw new Error("a member is offered Stop for the night");
    }
    const status = await member.evaluate(async () => (await fetch("/api/live/end", { method: "POST", credentials: "include" })).status);
    if (status !== 403) throw new Error(`a member's own call to end the night answered ${status}`);
  });

  await step("06-clip-that-from-the-member", async () => {
    await member.locator("body").click({ position: { x: 5, y: 5 } });
    await member.keyboard.press("c");
    await wait(2000);
    const live = await member.evaluate(async () => (await (await fetch("/api/live", { credentials: "include" })).json()).session.id);
    const detail = await member.evaluate(async (id) => (await (await fetch(`/api/sessions/${id}`, { credentials: "include" })).json()), live);
    if (detail.markers.length < 1) throw new Error("the shortcut made no marker");
    return `markers ${detail.markers.length}`;
  });

  await step("07-stopping-closes-the-room-for-both", async () => {
    await wait(8000);
    await admin.getByRole("button", { name: "Stop for the night" }).click();
    await admin.locator("[role=dialog], [role=alertdialog]").getByRole("button", { name: "Stop for the night" }).click();
    await admin.getByText(/being put together/).waitFor({ timeout: 30000 });
    await member.getByText(/being put together/).waitFor({ timeout: 30000 });
  });
} finally {
  await Promise.all(browsers.map((browser) => browser.close()));
}
