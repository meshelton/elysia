// Walks the real site in a real browser, against a server started with
// scripts/dev-services.sh and a seeded session. Saves a screenshot per step.
//
//   node apps/web/e2e/site.mjs --shots /some/dir
//
// It expects the site at http://localhost:5173 with the bootstrap admin from
// .env.dev and at least one ready session with one public clip.
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const shots = option("shots", "/tmp/site-shots");
const site = option("site", "http://localhost:5173");
const email = option("email", "admin@example.com");
const password = option("password", "dev-admin-password");
mkdirSync(shots, { recursive: true });

const browser = await chromium.launch({
  executablePath: option("chromium", "/usr/bin/chromium"),
  args: ["--autoplay-policy=no-user-gesture-required"],
});
const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: site });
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

try {
  await step("01-signed-out-goes-to-sign-in", async () => {
    await page.goto(`${site}/`);
    await page.getByLabel("Email").waitFor();
    return new URL(page.url()).pathname + new URL(page.url()).search;
  });

  await step("02-wrong-password", async () => {
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill("definitely-wrong");
    await page.getByRole("button", { name: /sign in/i }).click();
    const alert = page.getByRole("alert");
    await alert.waitFor();
    return (await alert.innerText()).trim();
  });

  await step("03-sign-in", async () => {
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: /sign in/i }).click();
    await page.getByRole("heading", { name: "Sessions" }).waitFor();
    return (await page.getByRole("link", { name: /test night/i }).first().innerText()).replace(/\s+/g, " ");
  });

  let sessionUrl;
  await step("04-viewer", async () => {
    await page.getByRole("link", { name: /test night/i }).first().click();
    await page.locator("video").first().waitFor();
    // Wait for the game video to have a picture.
    await page.waitForFunction(() => [...document.querySelectorAll("video")].some((v) => v.readyState >= 2 && v.videoWidth > 0));
    sessionUrl = page.url();
    const videos = await page.evaluate(() => [...document.querySelectorAll("video")].map((v) => `${v.videoWidth}x${v.videoHeight}`));
    return `videos on the page: ${videos.join(", ")}`;
  });

  await step("05-playback-keeps-cameras-in-sync", async () => {
    await page.keyboard.press("Space");
    await page.waitForTimeout(3000);
    const times = await page.evaluate(() => [...document.querySelectorAll("video")].map((v) => v.currentTime));
    await page.keyboard.press("Space");
    const spread = Math.max(...times) - Math.min(...times);
    if (!(Math.min(...times) > 1)) throw new Error(`videos did not play: ${times}`);
    if (spread > 0.5) throw new Error(`videos drifted ${spread.toFixed(2)}s apart: ${times}`);
    return `after 3s of play the videos are at ${times.map((t) => t.toFixed(2)).join(", ")}s`;
  });

  let clipTitle = `Browser clip ${Date.now().toString(36)}`;
  await step("06-make-a-clip", async () => {
    await page.getByRole("button", { name: "Back 5 seconds" }).click();
    await page.getByRole("button", { name: "Back 5 seconds" }).click();
    await page.getByRole("button", { name: "Forward 1 second" }).click();
    await page.keyboard.press("i");
    for (let i = 0; i < 4; i++) await page.getByRole("button", { name: "Forward 1 second" }).click();
    await page.keyboard.press("o");
    await page.getByLabel("Clip title").fill(clipTitle);
    // Suggested clips have a "Make clip" each; the clipper's own comes last.
    await page.getByRole("button", { name: /make clip|create clip|request/i }).last().click();
    const started = Date.now();
    const row = page.locator("li, tr, article, div").filter({ hasText: clipTitle }).last();
    await row.getByText(/ready|download/i).first().waitFor({ timeout: 60_000 });
    return `clip ready ${((Date.now() - started) / 1000).toFixed(1)}s after the click`;
  });

  await step("06b-one-click-suggested-clip", async () => {
    const suggestions = page.locator("section").filter({ has: page.getByRole("heading", { name: "Suggested clips" }) });
    const offered = await suggestions.getByRole("button", { name: "Make clip" }).count();
    if (offered === 0) return "skipped (the session has no markers)";
    const started = Date.now();
    await suggestions.getByRole("button", { name: "Make clip" }).first().click();
    await suggestions.getByText(/Clip made/).first().waitFor({ timeout: 60_000 });
    return `${offered} offered; one made ${((Date.now() - started) / 1000).toFixed(1)}s after the click`;
  });

  await step("07-admin-page", async () => {
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: /admin/i }).click();
    await page.getByRole("heading", { name: /invites/i }).waitFor();
    await page.getByText(/test night/i).first().waitFor();
    if ((await page.locator("main").count()) !== 1) throw new Error("the page has more than one main landmark");
    return (await page.locator("main").innerText()).split("\n").filter(Boolean).slice(0, 4).join(" | ");
  });

  let inviteLink;
  await step("08-create-invite", async () => {
    const invites = page.getByRole("region", { name: /invites/i }).or(page.locator("section").filter({ has: page.getByRole("heading", { name: /invites/i }) }));
    await invites.getByRole("button", { name: /create|make|new/i }).first().click();
    // The link is shown once, in a read-only field.
    const handle = await page.waitForFunction(() =>
      [...document.querySelectorAll("input")].map((i) => i.value).find((v) => v.includes("/signup?invite=")),
    );
    inviteLink = await handle.jsonValue();
    return inviteLink.replace(/invite=.*/, "invite=<token>");
  });

  await step("09-sign-out", async () => {
    await page.getByRole("button", { name: /sign out/i }).click();
    await page.getByLabel("Email").waitFor();
    await page.goto(sessionUrl);
    await page.getByLabel("Email").waitFor();
    return "a session page is no longer reachable";
  });

  const member = `friend-${Date.now().toString(36)}@example.com`;
  await step("10-sign-up-with-invite", async () => {
    await page.goto(inviteLink.startsWith("http") ? inviteLink : `${site}${inviteLink}`);
    await page.getByLabel("Name").fill("Friend");
    await page.getByLabel("Email").fill(member);
    await page.getByLabel("Password").fill("friend-password-1");
    await page.getByRole("button", { name: /create|sign up/i }).click();
    await page.getByRole("heading", { name: "Sessions" }).waitFor();
    const adminLinks = await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: /admin/i }).count();
    if (adminLinks !== 0) throw new Error("a member can see the admin link");
    return "signed in as a member; no admin link";
  });

  await step("11-member-cannot-open-admin", async () => {
    await page.goto(`${site}/admin`);
    await page.getByText(/not allowed/i).first().waitFor();
    return "not allowed";
  });

  await step("12-invite-cannot-be-reused", async () => {
    await page.getByRole("button", { name: /sign out/i }).click();
    await page.getByLabel("Email").waitFor();
    await page.goto(inviteLink.startsWith("http") ? inviteLink : `${site}${inviteLink}`);
    await page.getByLabel("Name").fill("Second");
    await page.getByLabel("Email").fill(`second-${Date.now().toString(36)}@example.com`);
    await page.getByLabel("Password").fill("second-password-1");
    await page.getByRole("button", { name: /create|sign up/i }).click();
    const alert = page.getByRole("alert");
    await alert.waitFor();
    return (await alert.innerText()).trim();
  });

  await step("13-shared-clip-signed-out", async () => {
    const clipPath = option("clip", "");
    if (!clipPath) return "skipped (no --clip /c/<id> given)";
    await page.goto(`${site}${clipPath}`);
    await page.locator("video").waitFor();
    await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
    return `title "${await page.title()}", video ${await page.evaluate(() => `${document.querySelector("video").videoWidth}x${document.querySelector("video").videoHeight}`)}`;
  });

  await step("14-private-clip-signed-out", async () => {
    await page.goto(`${site}/c/0193f1a0-0000-4000-8000-000000000000`);
    await page.getByText(/not found|not available|doesn't exist|does not exist/i).first().waitFor();
    return (await page.locator("body").innerText()).split("\n").filter(Boolean)[0];
  });
} finally {
  console.log(problems.length ? `browser problems:\n  ${[...new Set(problems)].join("\n  ")}` : "no console errors");
  await browser.close();
}
