// A Smash night with the detector connected (D47), end to end on the relay:
// a person in the room, a stretch of the real night of 2026-11-30 published
// as the game feed over WHIP by ffmpeg in real time, games turning into
// matches while the night is on (the live pass), each ended match cut from
// the live pieces, "Stop for the night", assembly, the offline pass that
// replaces the live run, and the games compared with what is known of that
// stretch. Optionally the detector is killed in the middle of a game.
//
//   node apps/web/e2e/smash-live.mjs --site http://localhost:5183 --from 5650 --seconds 1209 \
//     --footage ~/.local/share/smash-clips-footage/2026-11-30-3s --kill-at 600 --api-pid <pid> --out /some/dir
//
// Needs: the API with LIVE_BACKEND=relay, MATCH_WORKFLOW=on, DETECTION_LIVE=on,
// DETECTION_OFFLINE=on, NIGHT_MODULE=smash and DETECTORS (docs/RUNNING.md);
// the relay; the site; ffmpeg 8 or newer; Chromium. The footage is not in
// the repository: without it this says so and stops.
//
// It writes `report.json` (every look at the matches, both runs, the
// comparison) and `report.txt` to --out, with a screenshot per step.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { compareNight, reportNight, truthOf } from "@smash-clips/module-smash";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const site = option("site", "http://localhost:5173");
const email = option("email", "admin@example.com");
const password = option("password", "dev-admin-password");
const footage = option("footage", `${process.env.HOME}/.local/share/smash-clips-footage/2026-11-30-3s`);
const from = Number(option("from", "5650"));
const seconds = Number(option("seconds", "1209"));
const killAt = option("kill-at", undefined);
const apiPid = option("api-pid", undefined);
const out = option("out", "/tmp/smash-live");
const bitrate = option("bitrate", "6000k");
mkdirSync(out, { recursive: true });

const recording = join(footage, "game-preview.mp4");
if (!existsSync(recording) || !existsSync(join(footage, "session.json"))) {
  console.log(`skipped: no game-preview.mp4 and session.json in ${footage} (the footage is not in the repository)`);
  process.exit(0);
}
const eyes = JSON.parse(readFileSync(new URL("../../../crates/smash-detect/eval/2026-11-30.eyes.json", import.meta.url), "utf8"));
const truth = truthOf(JSON.parse(readFileSync(join(footage, "session.json"), "utf8")), eyes);

const browser = await chromium.launch({
  executablePath: option("chromium", "/usr/bin/chromium"),
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});
const page = await (await browser.newContext({ viewport: { width: 1400, height: 1000 } })).newPage();
const problems = [];
page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
const report = { from, seconds, looks: [], kill: undefined, live: undefined, offline: undefined };
const step = async (name, run) => {
  try {
    const note = await run();
    await page.screenshot({ path: `${out}/${name}.png`, fullPage: true });
    console.log(`ok   ${name}${note ? `: ${note}` : ""}`);
  } catch (error) {
    await page.screenshot({ path: `${out}/${name}-FAILED.png`, fullPage: true }).catch(() => {});
    console.log(`FAIL ${name}: ${String(error).split("\n")[0]}`);
    throw error;
  }
};
const api = (path, init) =>
  page.evaluate(
    async ([p, i]) => {
      const response = await fetch(p, { credentials: "include", ...(i ?? {}) });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : undefined };
    },
    [path, init],
  );
const post = (path, body) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const summary = (match) =>
  `${match.startedAt.toFixed(1)}-${match.endedAt?.toFixed(1) ?? "…"} ${match.mode ?? "?"} ` +
  match.players.map((p) => `${p.name ?? "?"}/${p.character ?? "?"}${p.place === 1 ? "*" : ""}`).join(" ") +
  ` KOs ${match.kos.length}`;

let sessionId;
let ffmpeg;
let ffmpegLog = "";
const startedAt = Date.now();
try {
  await step("01-sign-in-and-name-the-players", async () => {
    await page.goto(`${site}/`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: /sign in/i }).click();
    await page.getByRole("heading", { name: "Sessions" }).waitFor();
    // The detector knows three nicknames; they are the group's.
    const people = (await api("/api/smash/people")).body ?? [];
    const known = new Set(people.flatMap((person) => person.nicknames ?? []));
    for (const nickname of ["shelly", "szunami", "pprct."]) {
      if (known.has(nickname)) continue;
      const added = await post("/api/smash/admin/people", { displayName: nickname, nickname });
      if (added.status !== 200) throw new Error(`could not add ${nickname}: ${added.status}`);
    }
    return "shelly, szunami and pprct. are known";
  });

  await step("02-join-the-room", async () => {
    await page.getByRole("link", { name: "Live" }).click();
    await page.getByRole("button", { name: "Join" }).click({ timeout: 30000 });
    await page.getByRole("button", { name: "Clip that!" }).waitFor({ timeout: 30000 });
  });

  await step("03-the-game-feed-over-whip", async () => {
    const link = (await post("/api/live/obs-feeds", { label: "Smash" })).body.link;
    const code = new URL(link).searchParams.get("code");
    const feed = await (
      await fetch(`${site}/api/companion/feeds`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) })
    ).json();
    // As OBS sends it: H.264 at a realistic rate with a keyframe every second, Opus in stereo, in real time.
    ffmpeg = spawn(option("ffmpeg", "ffmpeg"), [
      "-hide_banner", "-loglevel", "warning", "-re", "-readrate_initial_burst", "0.01",
      "-ss", String(from), "-t", String(seconds), "-i", recording,
      "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-profile:v", "baseline", "-bf", "0",
      "-g", "30", "-keyint_min", "30", "-sc_threshold", "0", "-b:v", bitrate, "-maxrate", bitrate, "-bufsize", bitrate,
      "-pix_fmt", "yuv420p", "-c:a", "libopus", "-ac", "2", "-b:a", "128k",
      "-f", "whip", "-authorization", feed.streamKey, feed.whipUrl,
    ]);
    ffmpeg.stderr.on("data", (chunk) => (ffmpegLog = (ffmpegLog + chunk).slice(-4000)));
    ffmpeg.on("exit", (code) => (ffmpeg.exited = code ?? "signal"));
    for (let i = 0; i < 60 && sessionId === undefined; i++) {
      await wait(1000);
      sessionId = (await api("/api/live")).body?.session?.id;
    }
    if (sessionId === undefined) throw new Error(`no session after a minute; ffmpeg: ${ffmpegLog.slice(-300)}`);
    return `session ${sessionId}; recording ${from} s to ${from + seconds} s at ${bitrate}`;
  });

  await step("04-the-night-goes-on", async () => {
    const until = Date.now() + seconds * 1000;
    let killed = false;
    let shot = 0;
    while (Date.now() < until && ffmpeg.exited === undefined) {
      await wait(15000);
      const feedSeconds = (Date.now() - startedAt) / 1000;
      const matches = (await api(`/api/smash/sessions/${sessionId}/matches`)).body ?? [];
      const workflows = (await api("/api/admin/workflows")).body?.runs ?? [];
      const cuts = workflows.filter((run) => run.workflow === "MatchWatchable");
      report.looks.push({ at: Math.round(feedSeconds), matches, cuts: cuts.map((run) => ({ status: run.status, lastStep: run.lastStep, subject: run.subject })) });
      console.log(`     ${Math.round(feedSeconds)} s: ${matches.length} matches; ${matches.map(summary).join(" | ")}; cut runs: ${cuts.map((run) => run.lastStep ?? run.status).join(", ")}`);
      if (matches.length > shot) {
        shot = matches.length;
        await page.screenshot({ path: `${out}/04-room-${String(shot).padStart(2, "0")}-matches.png` });
      }
      if (killAt !== undefined && !killed && feedSeconds >= Number(killAt) && apiPid !== undefined) {
        killed = true;
        // The detector is the API's grandchild's sibling: find it among the API's children.
        const pids = execFileSync("pgrep", ["-P", apiPid, "-f", "smash-detect"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
        for (const pid of pids) process.kill(Number(pid), "SIGKILL");
        report.kill = { atFeedSeconds: Math.round(feedSeconds), recordingSeconds: Math.round(from + feedSeconds), pids, matchesBefore: matches.map(summary) };
        console.log(`     KILLED the detector (${pids.join(", ")}) at ${Math.round(feedSeconds)} s into the feed, recording ${Math.round(from + feedSeconds)} s`);
      }
    }
    if (ffmpeg.exited !== undefined && ffmpeg.exited !== 0) throw new Error(`ffmpeg stopped (${ffmpeg.exited}): ${ffmpegLog.slice(-400)}`);
    await wait(20000);
    report.live = (await api(`/api/smash/sessions/${sessionId}/matches`)).body ?? [];
    return `${report.live.length} matches found live: ${report.live.map(summary).join(" | ")}`;
  });

  await step("05-stop-for-the-night", async () => {
    await page.getByRole("button", { name: "Stop for the night" }).click();
    await page.locator("[role=dialog], [role=alertdialog]").getByRole("button", { name: "Stop for the night" }).click();
    await page.getByText(/being put together/).waitFor({ timeout: 60000 });
  });

  await step("06-assembled-and-detected-again", async () => {
    const started = Date.now();
    let detail;
    for (;;) {
      detail = (await api(`/api/sessions/${sessionId}`)).body;
      const runs = (await api("/api/admin/workflows")).body?.runs ?? [];
      const detection = runs.find((run) => run.workflow === "SessionDetection" && run.subject.includes(sessionId));
      if (detail?.status === "ready" && detection?.status === "done") {
        report.detection = detection;
        break;
      }
      if (detection?.status === "failed") throw new Error(`the offline pass failed: ${detection.detail}`);
      if (Date.now() - started > 60 * 60 * 1000) throw new Error("not done within an hour");
      await wait(10000);
    }
    report.tracks = detail.tracks.map((track) => ({ kind: track.kind, label: track.label, offset: track.offset }));
    report.offline = (await api(`/api/smash/sessions/${sessionId}/matches`)).body ?? [];
    report.workflows = ((await api("/api/admin/workflows")).body?.runs ?? []).filter((run) => run.subject.includes(sessionId) || run.workflow === "MatchWatchable");
    return `ready and detected again after ${Math.round((Date.now() - started) / 1000)} s (${report.detection.detail ?? report.detection.status}); ${report.offline.length} matches: ${report.offline.map(summary).join(" | ")}`;
  });

  await step("07-the-smash-pages", async () => {
    await page.goto(`${site}/sessions/${sessionId}`);
    await page.getByRole("region", { name: "Games" }).getByRole("article", { name: "Game 1", exact: true }).waitFor({ timeout: 30000 });
    const games = await page.getByRole("region", { name: "Games" }).getByRole("article").count();
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Stats" }).click();
    await page.getByRole("heading", { level: 1, name: "Smash stats" }).waitFor();
    await page.getByRole("table", { name: "Records by mode" }).waitFor();
    await page.screenshot({ path: `${out}/07-stats.png`, fullPage: true });
    await page.goto(`${site}/sessions/${sessionId}`);
    await page.getByRole("region", { name: "Games" }).waitFor();
    return `${games} games on the session page; stats page shown`;
  });

  await step("08-against-what-is-known", async () => {
    // The game feed's time zero is the recording at `from`; it sits at its track's offset on the session's timeline.
    const picture = report.tracks.find((track) => track.kind === "game" && !track.label.endsWith(" audio"));
    const offset = picture.offset - from;
    const options = { from: from + 5, to: from + seconds - 30, offset };
    const live = compareNight(report.live, truth, { ...options, reference: report.offline });
    const offline = compareNight(report.offline, truth, options);
    report.comparison = { offset, live: live.summary, offline: offline.summary };
    const text = [
      `Recording ${from} s to ${from + seconds} s; the game feed at ${picture.offset.toFixed(3)} s on the session's timeline.`,
      report.kill === undefined ? "" : `The detector was killed ${report.kill.atFeedSeconds} s into the feed (recording ${report.kill.recordingSeconds} s).`,
      "",
      reportNight("LIVE RUN (as the site showed it just before the stop) against what is known; KOs against the offline run", live),
      "",
      reportNight("OFFLINE RUN (after the stop, replacing the live run) against what is known", offline),
    ].join("\n");
    writeFileSync(`${out}/report.txt`, `${text}\n`);
    console.log(text);
    return `live ${live.summary.found}/${live.summary.known} found, offline ${offline.summary.found}/${offline.summary.known}`;
  });
} finally {
  ffmpeg?.kill("SIGINT");
  writeFileSync(`${out}/report.json`, JSON.stringify(report, null, 2));
  if (problems.length > 0) console.log(`page problems:\n  ${problems.slice(0, 10).join("\n  ")}`);
  await browser.close();
}
