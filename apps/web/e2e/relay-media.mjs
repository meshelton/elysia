// The room page's relay room with real media: two (then three) real
// Chromium tabs with fake cameras, the page's real mediasoup-client code,
// and a real mediasoup router. Checks what the unit tests cannot: that
// H.264 simulcast really goes up, that pictures and sound really arrive,
// that a small tile is sent the small copy and a large one the full
// picture, that off and on, a dropped socket, a second tab and the end of
// the night do to real media what they should.
//
//   node apps/web/e2e/relay-media.mjs [--shots /some/dir] [--chromium /usr/bin/chromium]
//
// Nothing else needs to be running. It starts, on free ports of 127.0.0.1:
// - `support/mediaRelay.mjs`: the page's side of the contract on a real
//   mediasoup router. A test tool, NOT the real relay: no recording, no
//   WHIP, no API. The site, sign-in and `POST /api/live/join` are not
//   involved either; tokens are signed here.
// - a Vite server for `relay-media.html`, a bare page around the real room.
//
// What this does not show: anything through the real relay or the real
// page (`live.mjs --backend relay` does that), OBS, TURN, other browsers.
import { mkdirSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { startMediaRelay } from "./support/mediaRelay.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const shots = option("shots", "/tmp/relay-media-shots");
mkdirSync(shots, { recursive: true });

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
/** Ask again and again until `check` returns something, or say what was last seen. */
const until = async (what, check, timeoutMs = 20000) => {
  const started = Date.now();
  let last;
  for (;;) {
    last = await check();
    if (last) return last;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await wait(250);
  }
};

const relay = await startMediaRelay();
const port = await freePort();
const web = await createServer({
  root: fileURLToPath(new URL("..", import.meta.url)),
  configFile: false,
  logLevel: "error",
  server: { host: "127.0.0.1", port, strictPort: true },
});
await web.listen();
const pageUrl = `http://127.0.0.1:${port}/e2e/relay-media.html`;

const browser = await chromium.launch({
  executablePath: option("chromium", "/usr/bin/chromium"),
  args: [
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
    "--auto-select-desktop-capture-source=Entire screen",
  ],
});
const problems = [];
const tabs = [];
const openTab = async (name) => {
  const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  const page = await context.newPage();
  page.on("console", (m) => m.type() === "error" && problems.push(`${name} console: ${m.text()}`));
  page.on("pageerror", (e) => problems.push(`${name} page error: ${e.message}`));
  await page.goto(pageUrl);
  await page.waitForFunction(() => window.harness !== undefined, null, { timeout: 60000 });
  const tab = {
    name,
    page,
    /** Call one of the page's harness functions. */
    call: (method, ...parameters) => page.evaluate(([m, p]) => window.harness[m](...p), [method, parameters]),
    state: () => page.evaluate(() => window.harness.state()),
    pictures: () => page.evaluate(() => window.harness.pictures()),
  };
  tabs.push(tab);
  return tab;
};
/** A picture on a tab that is really playing: decoded, and further on than a moment ago. */
const moving = async (tab, sid) => {
  const before = (await tab.pictures()).find((picture) => picture.sid === sid);
  await wait(700);
  const after = (await tab.pictures()).find((picture) => picture.sid === sid);
  return before && after && after.width > 0 && after.time > before.time ? after : undefined;
};
const step = async (name, run) => {
  try {
    const note = await run();
    for (const tab of tabs) await tab.page.screenshot({ path: `${shots}/${name}-${tab.name}.png` }).catch(() => {});
    console.log(`ok   ${name}${note ? `: ${note}` : ""}`);
  } catch (error) {
    for (const tab of tabs) await tab.page.screenshot({ path: `${shots}/${name}-${tab.name}-FAILED.png` }).catch(() => {});
    console.log(`FAIL ${name}: ${String(error).split("\n")[0]}`);
    throw error;
  }
};
const person = (state, name) => state.people.find((each) => each.name === name);

let failed = false;
try {
  const kim = await openTab("kim");
  const sam = await openTab("sam");
  let camera;

  await step("01-both-join", async () => {
    await kim.call("join", relay.url, await relay.token("u-kim", "Kim"));
    await sam.call("join", relay.url, await relay.token("u-sam", "Sam"));
    await until("each to see the other", async () => (await kim.state()).people.length === 2 && (await sam.state()).people.length === 2);
    const state = await kim.state();
    return `Kim sees ${state.people.map((each) => each.name + (each.isLocal ? " (you)" : "")).join(", ")}; phase ${state.phase}`;
  });

  await step("02-kim-publishes-microphone-and-camera", async () => {
    await kim.call("microphone", true);
    await kim.call("camera", true);
    camera = person(await kim.state(), "Kim").camera.sid;
    const produced = relay.log.filter((entry) => entry.event === "produced" && entry.peerId === "u-kim");
    const video = produced.find((entry) => entry.source === "camera");
    if (video?.codec?.toLowerCase() !== "video/h264") throw new Error(`the camera went up as ${video?.codec}`);
    if (video.encodings !== 2) throw new Error(`the camera went up in ${video.encodings} size(s), not 2`);
    // Both sizes really arrive at the relay.
    const stats = await until("both sizes to arrive", async () => {
      const layers = await relay.producerStats(camera);
      return layers.length === 2 && layers.every((layer) => layer.bitrate > 0) ? layers : undefined;
    });
    return `camera ${video.codec}, sizes ${video.rids.join("+")}: ${stats.map((layer) => `${layer.rid} ${Math.round(layer.bitrate / 1000)} kbit/s`).join(", ")}; microphone ${produced.find((entry) => entry.source === "mic")?.codec}`;
  });

  await step("03-sam-receives-the-small-copy-in-a-tile", async () => {
    const picture = await until("Kim's camera to play on Sam's page", () => moving(sam, camera));
    // A 180-pixel tile gets the quarter-size copy: 320 wide from a 1280-wide camera.
    const small = await until("the small copy", async () => {
      const now = (await sam.pictures()).find((each) => each.sid === camera);
      return now && now.width > 0 && now.width <= 400 ? now : undefined;
    });
    const layers = relay.consumerLayers("u-sam").find((each) => each.trackId === camera);
    if (layers.preferred !== 0) throw new Error(`Sam's consumer prefers layer ${layers.preferred}`);
    const mine = (await kim.pictures()).find((each) => each.sid === camera);
    return `Sam decodes ${small.width}x${small.height} drawn ${picture.drawn}px wide (relay sends layer ${layers.current}); Kim's own preview ${mine?.width}x${mine?.height}`;
  });

  await step("04-a-large-view-gets-the-full-picture", async () => {
    await sam.call("resize", camera, 900);
    const large = await until("the full picture", async () => {
      const now = (await sam.pictures()).find((each) => each.sid === camera);
      return now && now.width >= 1000 ? now : undefined;
    });
    await sam.call("resize", camera, 180);
    const small = await until("the small copy again", async () => {
      const now = (await sam.pictures()).find((each) => each.sid === camera);
      return now && now.width <= 400 ? now : undefined;
    });
    return `drawn 900px: ${large.width}x${large.height}; drawn 180px again: ${small.width}x${small.height}`;
  });

  await step("05-speaking", async () => {
    // Chromium's fake microphone beeps; the relay's level observer hears it.
    await until("Sam to see Kim speaking", async () => person(await sam.state(), "Kim").speaking, 15000);
    return "Sam sees Kim speaking";
  });

  await step("06-camera-off-and-on", async () => {
    await kim.call("camera", false);
    await until("Sam to see the camera off", async () => person(await sam.state(), "Kim").camera?.muted === true);
    if ((await sam.pictures()).some((each) => each.sid === camera)) throw new Error("the picture is still on Sam's page");
    await kim.call("camera", true);
    await until("Sam to see the camera on", async () => person(await sam.state(), "Kim").camera?.muted === false);
    const again = person(await kim.state(), "Kim").camera.sid;
    if (again !== camera) throw new Error("the camera was published again as a new track");
    const picture = await until("the picture to play again", () => moving(sam, camera));
    return `same track ${camera.slice(0, 8)}; playing again at ${picture.width}x${picture.height}`;
  });

  await step("07-mute-and-unmute", async () => {
    await kim.call("microphone", false);
    await until("Sam to see Kim muted", async () => person(await sam.state(), "Kim").microphone?.muted === true);
    await kim.call("microphone", true);
    await until("Sam to see Kim unmuted", async () => person(await sam.state(), "Kim").microphone?.muted === false);
  });

  let feed;
  await step("08-a-capture-card-arrives-only-when-picked", async () => {
    await kim.call("captureCard", "Switch");
    feed = await until("Sam's picker to learn of the feed", async () => (await sam.state()).feeds.find((each) => each.label === "Switch"));
    await wait(1500);
    if (relay.consumerLayers("u-sam").some((each) => each.trackId === feed.id)) throw new Error("the feed is received before it was picked");
    await sam.call("watch", feed.id);
    const picture = await until("the feed to play", () => moving(sam, feed.id));
    await sam.call("watch", undefined);
    await until("the feed to be given up", () => !relay.consumerLayers("u-sam").some((each) => each.trackId === feed.id));
    const produced = relay.log.findLast((entry) => entry.event === "produced" && entry.source === "game");
    return `"${feed.label}" of ${feed.ownerName}: ${picture.width}x${picture.height}, ${produced.codec} in ${produced.encodings} size; not received before or after being watched`;
  });

  await step("09-a-screen-share-with-what-the-browser-gives", async () => {
    try {
      await kim.call("screen");
    } catch (error) {
      // A headless Chromium may have no screen to offer. That is this machine's limit, not the page's.
      return `SKIPPED: this browser would not share a screen (${String(error).split("\n")[0].slice(0, 120)})`;
    }
    const screen = await until("Sam to see the screen share", async () => (await sam.state()).feeds.find((each) => each.label === "Kim's screen"));
    await sam.call("watch", screen.id);
    const picture = await until("the screen to play", () => moving(sam, screen.id));
    await sam.call("watch", undefined);
    await kim.call("stopFeed", screen.id);
    await until("the share to end for Sam", async () => !(await sam.state()).feeds.some((each) => each.label === "Kim's screen"));
    return `${picture.width}x${picture.height}${screen.audio ? ", with sound" : ", no sound offered"}; stopped`;
  });

  await step("10-a-dropped-socket-does-not-interrupt-media", async () => {
    relay.drop("u-kim");
    await until("Kim to notice and come back", async () => {
      const { phases, phase } = await kim.state();
      return phases.includes("reconnecting") && phase === "connected";
    });
    if (!relay.log.some((entry) => entry.event === "resumed" && entry.peerId === "u-kim")) throw new Error("Kim did not resume");
    const picture = await until("Kim's camera still playing for Sam", () => moving(sam, camera));
    const now = person(await kim.state(), "Kim").camera.sid;
    if (now !== camera) throw new Error("the camera is a different track after the drop");
    // And the socket works again: a change still gets through.
    await kim.call("microphone", false);
    await until("Sam to see Kim muted after the drop", async () => person(await sam.state(), "Kim").microphone?.muted === true);
    return `phases ${(await kim.state()).phases.join(" > ")}; Sam still decoding ${picture.width}x${picture.height}`;
  });

  await step("11-a-second-tab-takes-the-place-of-the-first", async () => {
    const second = await openTab("kim-2");
    await second.call("join", relay.url, await relay.token("u-kim", "Kim"));
    await until("the first tab to give way", async () => (await kim.state()).ended === "elsewhere");
    await until("Sam to see one Kim, with nothing published", async () => {
      const state = await sam.state();
      return state.people.length === 2 && person(state, "Kim").camera === undefined && state.feeds.length === 0;
    });
    return `first tab: ${(await kim.state()).phase} (${(await kim.state()).ended}); second tab: ${(await second.state()).phase}`;
  });

  await step("12-the-night-is-stopped", async () => {
    relay.closeRoom();
    await until("everyone to be told", async () => (await sam.state()).ended === "closed" && (await tabs[2].state()).ended === "closed");
    return "Sam and the second tab: ended, closed";
  });
} catch {
  failed = true;
} finally {
  await browser.close();
  await web.close();
  await relay.stop();
}

if (problems.length > 0) {
  console.log(`\n${problems.length} problem(s) in the browser console:`);
  for (const problem of [...new Set(problems)]) console.log(`  ${problem}`);
}
console.log(`\nscreenshots: ${shots}`);
process.exit(failed ? 1 : 0);
