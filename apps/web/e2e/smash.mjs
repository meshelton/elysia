// Walks the Smash pages in a real browser, against a running site and a
// Smash night seeded up to its live run. Saves a screenshot per step.
//
//   node apps/server/src/app/seed-smash.ts --stage live      # prints the session id
//   node apps/web/e2e/smash.mjs --shots /some/dir
//
// It looks at the games the live run found, fixes one and watches the stats
// follow, answers the "who is this?" questions, then runs the offline run
// itself (the seed's second stage, which needs the server's environment) and
// checks that the games kept their fixes, and makes a clip of a KO.
//
// It expects the bootstrap admin from .env.dev and the newest session to be
// the seeded night. Run it once per seeded night: it changes what it finds.
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const shots = option("shots", "/tmp/smash-shots");
const site = option("site", "http://localhost:5173");
const email = option("email", "admin@example.com");
const password = option("password", "dev-admin-password");
const title = option("title", "Smash night");
mkdirSync(shots, { recursive: true });

const browser = await chromium.launch({
  executablePath: option("chromium", "/usr/bin/chromium"),
  args: ["--autoplay-policy=no-user-gesture-required"],
});
const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
const page = await context.newPage();
const problems = [];
page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text()}`));
page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
const step = async (name, run) => {
  try {
    const note = await run();
    await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });
    console.log(`ok   ${name}${note ? `: ${note}` : ""}`);
  } catch (error) {
    await page.screenshot({ path: `${shots}/${name}-FAILED.png`, fullPage: true }).catch(() => {});
    console.log(`FAIL ${name}: ${String(error).split("\n")[0]}`);
    throw error;
  }
};

const nav = (name) => page.getByRole("navigation", { name: "Main" }).getByRole("link", { name });
const games = () => page.getByRole("region", { name: "Games" });
const game = (number) => games().getByRole("article", { name: `Game ${number}`, exact: true });
const line = async (locator) => (await locator.innerText()).replace(/\s+/g, " ").trim();
/** A row of a table on the stats page, as text. */
const statsRow = (table, who) => line(page.getByRole("table", { name: table }).getByRole("row").filter({ has: page.getByRole("rowheader", { name: who, exact: true }) }));
const openStats = async () => {
  await nav("Stats").click();
  await page.getByRole("heading", { level: 1, name: "Smash stats" }).waitFor();
  await page.getByRole("table", { name: "Records by mode" }).waitFor();
};

let sessionUrl;
const openSession = async () => {
  await page.goto(sessionUrl);
  await games().getByRole("article").first().waitFor();
};

try {
  await step("01-sign-in", async () => {
    await page.goto(`${site}/`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: /sign in/i }).click();
    await page.getByRole("heading", { name: "Sessions" }).waitFor();
    return `the navigation has ${await line(page.getByRole("navigation", { name: "Main" }))}`;
  });

  await step("02-the-live-run's-games", async () => {
    await page.getByRole("link", { name: new RegExp(title, "i") }).first().click();
    await games().getByRole("article").first().waitFor();
    sessionUrl = page.url();
    const count = await games().getByRole("article").count();
    if (count !== 7) throw new Error(`expected the six games and the one that never was, found ${count}`);
    if ((await page.getByRole("region", { name: "Matches" }).count()) !== 0) throw new Error("the plain list of matches is shown as well");
    const headings = [];
    for (let n = 1; n <= count; n++) headings.push(await line(game(n).getByRole("heading")));
    return headings.join(" | ");
  });

  await step("03-a-game-up-close", async () => {
    await game(1).scrollIntoViewIfNeeded();
    const players = await line(game(1).getByRole("table"));
    const kos = await game(1).getByRole("list", { name: "KOs of game 1" }).getByRole("button").allInnerTexts();
    if (kos.length < 2) throw new Error(`game 1 shows ${kos.length} KOs`);
    // Jumping to a KO moves the videos.
    await game(1).getByRole("list", { name: "KOs of game 1" }).getByRole("button").first().click();
    await page.waitForFunction(() => [...document.querySelectorAll("video")].some((v) => v.currentTime > 10));
    const strangers = await games().getByText("who is this?").count();
    return `${await line(game(1).locator(".smash-result"))} ${players} || KOs: ${kos.join("; ")} || ${strangers} meters ask "who is this?"`;
  });

  let before;
  await step("04-stats-before", async () => {
    await openStats();
    before = { szunami: await statsRow("Records by mode", "Szunami"), ratings: await line(page.getByRole("table", { name: "Ratings" })) };
    return `${await line(page.locator(".smash-stats > p").first())} || ${before.szunami} || ${before.ratings}`;
  });

  await step("05-fix-the-game-nobody-won", async () => {
    await openSession();
    const result = await line(game(3).locator(".smash-result"));
    if (!result.startsWith("No winner recorded.")) throw new Error(`game 3 says "${result}"`);
    await game(3).getByRole("button", { name: /Fix this match/ }).click();
    const form = game(3).getByRole("form", { name: "Fix game 3" });
    await form.getByRole("combobox", { name: "Place of Shelly" }).selectOption("2");
    await form.getByRole("combobox", { name: "Place of Szunami" }).selectOption("1");
    await form.getByRole("combobox", { name: "Place of pprct." }).selectOption("3");
    await game(3).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${shots}/05a-the-fix-form.png`, fullPage: true });
    await form.getByRole("button", { name: "Save the fix" }).click();
    await game(3).getByText("Szunami won.").waitFor();
    await game(3).getByText("fixed by hand").waitFor();
    return `was "${result}", now "${await line(game(3).locator(".smash-result"))}"`;
  });

  await step("06-the-stats-follow-the-fix", async () => {
    await openStats();
    const after = await statsRow("Records by mode", "Szunami");
    if (after === before.szunami) throw new Error(`Szunami's record did not change: ${after}`);
    // The rating waits: that game has a "who is this?" in it, and is rated once the question is answered (step 08).
    return `Szunami before: ${before.szunami} || after: ${after}`;
  });

  await step("07-who-is-this", async () => {
    await nav("Admin").click();
    const who = page.getByRole("region", { name: "Smash: who is this?" });
    await who.getByText("pprct.", { exact: true }).waitFor();
    const asked = await line(who.getByRole("list"));
    await who.getByRole("combobox", { name: "Who is pprct.?" }).selectOption({ label: "Pprct" });
    const asking = (name) => who.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
    await asking("pprct.").getByRole("button", { name: /That’s them/ }).click();
    await who.getByText("pprct.", { exact: true }).waitFor({ state: "detached" });
    await who.getByRole("combobox", { name: "Who is tk?" }).selectOption({ label: "Someone new, with no account (a guest)" });
    await asking("tk").getByRole("button", { name: /That’s them/ }).click();
    await who.getByText("Every nickname seen in a game belongs to someone.").waitFor();
    // A second nickname for someone.
    const nicknames = page.getByRole("region", { name: "Smash: nicknames" });
    await nicknames.getByRole("textbox", { name: "New nickname for Shelly" }).fill("Shells");
    await nicknames.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Shelly", exact: true }) }).getByRole("button", { name: /^Add/ }).click();
    await nicknames.getByText("shelly, Shells").waitFor();
    await nicknames.scrollIntoViewIfNeeded();
    return `asked: ${asked} || now: ${await line(nicknames.getByRole("table"))}`;
  });

  await step("08-stats-with-everyone-named", async () => {
    await openStats();
    const rated = await page.getByRole("table", { name: "Ratings" }).getByRole("rowheader").allInnerTexts();
    if (rated.length !== 4) throw new Error(`expected four rated players, found ${rated.join(", ")}`);
    if ((await line(page.getByRole("table", { name: "Ratings" }))) === before.ratings) throw new Error("the ratings did not change");
    return `rated: ${rated.join(", ")} || duos: ${await line(page.getByRole("table", { name: "Best duos" }))}`;
  });

  await step("09-the-offline-run-replaces-the-live-one", async () => {
    await openSession();
    const fighterBefore = await line(game(5).getByRole("table"));
    const sessionId = new URL(sessionUrl).pathname.split("/").pop();
    const output = execFileSync("node", ["apps/server/src/app/seed-smash.ts", "--stage", "offline", "--session", sessionId], {
      cwd: new URL("../../..", import.meta.url).pathname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
    await openSession();
    const count = await games().getByRole("article").count();
    if (count !== 6) throw new Error(`expected the six real games after the offline run, found ${count}`);
    // The member's fix and the seed's are still there.
    await game(3).getByText("Szunami won.").waitFor();
    await game(3).getByText("fixed by hand").waitFor();
    await game(6).getByRole("cell", { name: "Mii Brawler" }).first().waitFor();
    const inferred = await games().getByText(/worked out from the stock count/).count();
    if (inferred !== 0) throw new Error(`${inferred} KOs are still worked out from stock counts`);
    if ((await game(5).getByText("no results screen").count()) !== 0) throw new Error("game 5 still has no results screen");
    return `${output.trim()} || game 5 before: ${fighterBefore} || after: ${await line(game(5).getByRole("table"))}`;
  });

  await step("10-a-KO-becomes-a-clip", async () => {
    const suggestions = page.locator("section").filter({ has: page.getByRole("heading", { name: "Suggested clips" }) });
    const rows = suggestions.getByRole("listitem");
    const offered = await rows.count();
    const ko = rows.filter({ hasText: "KO'd" }).first();
    const what = await ko.getAttribute("aria-label");
    await ko.scrollIntoViewIfNeeded();
    const started = Date.now();
    await ko.getByRole("button", { name: /Make clip/ }).click();
    await ko.getByText(/Clip made/).waitFor({ timeout: 60_000 });
    await ko.getByText(/ready/i).waitFor({ timeout: 120_000 });
    return `${offered} suggestions; made "${what}" in ${((Date.now() - started) / 1000).toFixed(1)}s: ${await line(ko)}`;
  });

  await step("11-the-clip-plays", async () => {
    const suggestions = page.locator("section").filter({ has: page.getByRole("heading", { name: "Suggested clips" }) });
    const link = suggestions.getByRole("listitem").filter({ hasText: "Clip made" }).first().getByRole("link");
    const href = await link.getAttribute("href");
    await page.goto(`${site}${href}`);
    await page.locator("video").waitFor();
    await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
    const video = await page.evaluate(() => {
      const v = document.querySelector("video");
      return `${v.videoWidth}x${v.videoHeight}, ${v.duration.toFixed(1)}s`;
    });
    return `"${await page.title()}", ${video}`;
  });

  await step("12-stats-at-the-end", async () => {
    await page.goto(`${site}/smash/stats`);
    await page.getByRole("table", { name: "Ratings" }).waitFor();
    if ((await page.locator("main").count()) !== 1) throw new Error("the page has more than one main landmark");
    return `${await line(page.locator(".smash-stats > p").first())} || ${await line(page.getByRole("table", { name: "Head-to-head" }))}`;
  });
} finally {
  console.log(problems.length ? `browser problems:\n  ${[...new Set(problems)].join("\n  ")}` : "no console errors");
  await browser.close();
}
