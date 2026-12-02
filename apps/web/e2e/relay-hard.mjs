// The hard cases of a night on the relay, against the real site, API and
// relay on this machine (docs/DECISIONS.md D45): what a short happy night
// (`live.mjs`, `live-two.mjs`) never meets. Each scenario is a night of its
// own with two people in real Chromium, and ends by stopping the night and
// waiting for its session.
//
//   node apps/web/e2e/relay-hard.mjs              every scenario, about ten minutes
//   node apps/web/e2e/relay-hard.mjs resume stall the ones named
//
//   resume         a socket that drops and comes back within the grace time
//   reload         a page reload: a full join, the old peer replaced
//   beyond         a socket down for longer than the grace time
//   stopped-away   the night is stopped while one page's socket is down
//   second-tab     the same person joins from a second tab
//   empty          everyone leaves without stopping
//   relay-restart  the relay is killed and started again
//   recorder-kill  the live recorder is killed
//   stall          media stalls for twenty seconds (ICE restart), and the files keep the gap
//   devices        another camera and another microphone, mid-night
//   screen         a screen share with its sound
//
// It needs the local stack as docs/RUNNING.md starts it, with two things
// more: the relay started with RELAY_DEBUG=1 (its packet counters), and the
// API with RELAY_EMPTY_ROOM_SECONDS=20 (so `empty` waits twenty seconds and
// not five minutes):
//
//   scripts/dev-services.sh up
//   RELAY_DEBUG=1 scripts/dev-services.sh relay
//   set -a; source .env.dev; set +a
//   RELAY_EMPTY_ROOM_SECONDS=20 node apps/server/src/app/main.ts
//   pnpm --filter @smash-clips/web dev
//
// It kills, pauses and restarts the relay's container (`sc-relay-dev`).
// Exits with the number of checks that failed.
import {
  blockSockets, bucketKeys, call, check, docker, dropSocket, failures, framesDecoded, invite, join, joinAgain, launch, liveSession, newPage, packetsOf,
  peopleNames, pictures, relay, RELAY_CONTAINER, relayHealth, relayStats, say, session, signIn, stopNight, tracksAt, tracksOf, until, wait, waitReady,
} from "./support/relayNight.mjs";

const LOST = "The connection to the live room was lost.";
const says = async (page, text) => (await page.getByText(text).count()) > 0;

/** Two browsers, an admin and a member, both in the room with camera and microphone. */
const twoPeople = async (adminFlags = []) => {
  const browsers = [await launch(adminFlags), await launch()];
  const [admin, member] = await Promise.all(browsers.map(newPage));
  await signIn(admin);
  await invite(admin, member, `Member ${Date.now() % 100000}`);
  await join(admin);
  await join(member);
  await until(async () => (await peopleNames(admin)).length === 2, 20);
  const room = await until(() => liveSession(admin), 30, 1000);
  await until(async () => (await pictures(member)) >= 2, 20);
  return { admin, member, room, close: () => Promise.all(browsers.map((browser) => browser.close())) };
};
/** Stops the night and waits for its session. */
const finish = async (night, expectTracks, page = night.admin) => {
  await stopNight(page);
  const { detail, after } = await waitReady(page, night.room);
  say(`session ${night.room} ready after ${after} s, ${detail.duration.toFixed(1)} s long: ${tracksOf(detail)}`);
  if (expectTracks !== undefined) check(`the session has ${expectTracks} tracks`, detail.tracks.length === expectTracks, `${detail.tracks.length}`);
  return detail;
};
const sameTracks = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const newOnes = (now, before) => now.filter((track) => !before.includes(track)).length;

const scenarios = {
  resume: async (night) => {
    const before = await tracksAt(night.room);
    const joins = night.admin.relay.requests("join").length;
    await wait(3000);
    await dropSocket(night.admin);
    const reconnecting = await until(() => says(night.admin, "Reconnecting"), 5, 100);
    const back = await until(() => night.admin.relay.requests("join").length > joins && night.admin.relay.sockets.at(-1).received.some((frame) => frame.includes('"ok":true')), 20);
    check("the page showed Reconnecting and opened a new socket with its resume key", !!reconnecting && !!back && night.admin.relay.requests("join").at(-1).includes('"resume"'));
    await wait(3000);
    check("the same tracks are still published", sameTracks(await tracksAt(night.room), before));
    check("the other person was told nothing", night.member.relay.notifications("peerLeft").length === 0 && night.member.relay.notifications("trackEnded").length === 0);
    check("and still sees two moving pictures", (await pictures(night.member)) >= 2);
    await finish(night, 4);
  },

  reload: async (night) => {
    const before = await tracksAt(night.room);
    await wait(3000);
    await night.admin.reload();
    await joinAgain(night.admin);
    const after = await until(async () => {
      const now = await tracksAt(night.room);
      return now.length === 4 && newOnes(now, before) === 2;
    }, 20);
    check("after the reload the admin is in the same room and session, with two new tracks", !!after && (await liveSession(night.admin)) === night.room);
    await until(async () => (await pictures(night.member)) >= 2, 20);
    check("the other person sees the admin again", (await peopleNames(night.member)).length === 2 && (await pictures(night.member)) >= 2);
    await wait(5000);
    const detail = await finish(night, 6);
    const mine = (kind) => detail.tracks.filter((track) => track.label === "Admin" && track.kind === kind).length;
    check("one person, two recorded tracks per source (D26)", mine("camera") === 2 && mine("mic") === 2);
  },

  beyond: async (night) => {
    const before = await tracksAt(night.room);
    await blockSockets(night.admin, true);
    const droppedAt = Date.now();
    await dropSocket(night.admin);
    const lost = await until(() => says(night.admin, LOST), 40, 250);
    check("the page gives up and says the connection was lost", !!lost, `${((Date.now() - droppedAt) / 1000).toFixed(1)} s after the drop`);
    const gone = await until(async () => (await tracksAt(night.room)).length === 2, 30);
    check("the relay dropped the peer and its tracks after the grace time", !!gone, `${((Date.now() - droppedAt) / 1000).toFixed(1)} s after the drop`);
    check("the other person was told the admin left", night.member.relay.notifications("peerLeft").length === 1);
    await blockSockets(night.admin, false);
    await joinAgain(night.admin);
    const again = await until(async () => {
      const now = await tracksAt(night.room);
      return now.length === 4 && newOnes(now, before) === 2;
    }, 20);
    check("joining again puts the admin back in the same night with new tracks", !!again && (await liveSession(night.admin)) === night.room);
    await wait(4000);
    await finish(night, 6);
  },

  "stopped-away": async (night) => {
    await wait(4000);
    await blockSockets(night.member, true);
    await dropSocket(night.member);
    await wait(1500);
    await stopNight(night.admin);
    await night.admin.getByText(/being put together/).waitFor({ timeout: 30000 });
    await wait(2000);
    await blockSockets(night.member, false);
    const over = await until(() => says(night.member, /being put together/), 30, 250);
    check("back on a socket, the page says the night is over, not that the connection was lost", !!over && !(await says(night.member, LOST)), `the resume was answered ${night.member.relay.answers().at(-1)}`);
    const { detail } = await waitReady(night.admin, night.room);
    check("the session has all four tracks", detail.tracks.length === 4, tracksOf(detail));
  },

  "second-tab": async (night) => {
    const before = await tracksAt(night.room);
    const second = await night.admin.context().newPage();
    await join(second);
    const told = await until(() => says(night.admin, /from another tab or device/), 20, 250);
    check("the first tab is told it was replaced", !!told && night.admin.relay.notifications("ended").some((frame) => frame.includes("elsewhere")));
    const now = await until(async () => {
      const tracks = await tracksAt(night.room);
      return tracks.length === 4 && newOnes(tracks, before) === 2;
    }, 20);
    check("the second tab's tracks took the first one's place", !!now);
    check("the other person still sees two people", (await peopleNames(night.member)).length === 2);
    await wait(3000);
    await finish(night, 6, second);
  },

  empty: async (night) => {
    await wait(5000);
    await night.member.getByRole("button", { name: "Leave" }).click();
    await night.admin.getByRole("button", { name: "Leave" }).click();
    const leftAt = Date.now();
    const emptied = await until(async () => (await relay("GET", `/v1/rooms/${night.room}`)).body?.peers.length === 0, 10);
    check("the relay's room is empty, still open, and the night still being recorded", !!emptied && (await relay("GET", `/v1/rooms/${night.room}`)).body?.state === "open" && (await session(night.admin, night.room)).status === "recording");
    const ended = await until(async () => (await session(night.admin, night.room)).status !== "recording", 420, 1000);
    check("the API ended the night by itself after the wait", !!ended, `${((Date.now() - leftAt) / 1000).toFixed(0)} s after the last person left`);
    const { detail } = await waitReady(night.admin, night.room);
    check("and it was assembled with all four tracks", detail.tracks.length === 4, tracksOf(detail));
  },

  "relay-restart": async (night) => {
    await night.admin.getByRole("button", { name: "Add a capture card" }).click();
    await night.admin.getByRole("button", { name: "Add this feed" }).click();
    await wait(8000);
    say("killing the relay");
    const killedAt = Date.now();
    const since = () => `${((Date.now() - killedAt) / 1000).toFixed(1)} s after the kill`;
    docker("kill", RELAY_CONTAINER);
    await wait(3000);
    docker("start", RELAY_CONTAINER);
    const up = await until(relayHealth, 30);
    say(`the relay is back as run ${up.run}, ${since()}`);
    const reopened = await until(async () => (await relay("GET", `/v1/rooms/${night.room}`)).status === 200, 30);
    check("the API opened the night's room again on the new relay", !!reopened, since());
    const lost = await until(async () => (await says(night.admin, LOST)) && (await says(night.member, LOST)), 60, 500);
    check("both pages say the connection was lost, and the night is still being recorded", !!lost && (await liveSession(night.admin)) === night.room, since());
    await joinAgain(night.admin);
    await joinAgain(night.member);
    check("both are back in the same room on the new relay", !!(await until(async () => (await tracksAt(night.room)).length === 4, 20)));
    await until(async () => (await pictures(night.member)) >= 2, 20);
    await wait(8000);
    // Five tracks before the kill (two people and a capture card), four after.
    await finish(night, 9);
  },

  "recorder-kill": async (night) => {
    await wait(8000);
    const pid = (await relayStats()).recorder.pid;
    say(`killing the recorder (pid ${pid} in the container)`);
    docker("exec", RELAY_CONTAINER, "sh", "-c", `kill -9 ${pid}`);
    const states = [];
    const back = await until(async () => {
      const health = await relayHealth();
      states.push(health?.recorder);
      return states.includes("restarting") && health?.recorder === "running";
    }, 20, 50);
    check("health said restarting, then running", !!back, [...new Set(states)].join(" -> "));
    check("nobody in the room noticed", (await pictures(night.member)) >= 2 && night.member.relay.notifications("trackEnded").length === 0);
    await wait(10000);
    // live/<room>/<track>/<part>/<piece>.m4s
    const parts = new Map();
    for (const key of bucketKeys(`live/${night.room}/`).filter((each) => each.endsWith(".m4s"))) {
      const [track, part] = key.split("/").slice(-3);
      parts.set(track, (parts.get(track) ?? new Set()).add(part));
    }
    check("every track's live pieces resumed as part 2", parts.size === 4 && [...parts.values()].every((set) => set.has("1") && set.has("2")));
    await finish(night, 4);
  },

  stall: async (night) => {
    await wait(4000);
    const before = await packetsOf(night.room);
    say("freezing the relay's processes for about twenty seconds");
    docker("pause", RELAY_CONTAINER);
    let reconnecting;
    try {
      reconnecting = await until(() => says(night.admin, "Reconnecting"), 12, 200);
      await wait(12000);
    } finally {
      docker("unpause", RELAY_CONTAINER);
    }
    const thawedAt = Date.now();
    check("the page showed Reconnecting while media was gone", !!reconnecting);
    const restarted = await until(() => night.admin.relay.requests("restartIce").length > 0 && night.admin.relay.answers().some((frame) => frame.includes("iceParameters") && !frame.includes("routerRtpCapabilities")), 30);
    check("the page asked for an ICE restart and the relay answered", !!restarted, `${night.admin.relay.requests("restartIce").length} requests`);
    const flowing = await until(async () => {
      const now = await packetsOf(night.room);
      return Object.keys(before).length === 4 && Object.keys(before).every((track) => (now[track] ?? 0) > before[track] + 100);
    }, 40, 1000);
    check("the same four tracks carry on after it", !!flowing, `${((Date.now() - thawedAt) / 1000).toFixed(1)} s after the thaw`);
    const earlier = await framesDecoded(night.member);
    await wait(4000);
    const later = await framesDecoded(night.member);
    check("the other person is decoding both pictures again, and nobody was dropped", later.every((n, i) => n > earlier[i] + 30) && (await peopleNames(night.member)).length === 2 && !(await says(night.admin, "Reconnecting")));
    const stoppedAt = Date.now();
    const detail = await finish(night, 4);
    // The night's length is its tracks' length, stall included: a file that lost its gap would make it far shorter (D45).
    const played = (stoppedAt - Date.parse(detail.startedAt)) / 1000;
    check("the recordings kept the stall as a gap: the session is as long as the night was", Math.abs(detail.duration - played) < 3, `${detail.duration.toFixed(1)} s recorded, ${played.toFixed(1)} s from the first track to the stop`);
  },

  // Chromium's second fake camera delivers a depth format that gives no picture; the third is an ordinary one.
  devices: async (night) => {
    const admin = night.admin;
    const cameraSelect = admin.locator("select").filter({ has: admin.locator("option", { hasText: "fake_device_0" }) });
    const microphoneSelect = admin.locator("select").filter({ has: admin.locator("option", { hasText: "Fake Audio Input 1" }) });
    const offered = [await cameraSelect.locator("option").count(), await microphoneSelect.locator("option").count()];
    if (!check("this Chromium offers three cameras and two microphones", offered[0] >= 3 && offered[1] >= 2, offered.join(" and "))) return finish(night);
    const ownPreview = () => admin.evaluate(() => [...document.querySelectorAll("video")].map((v) => v.srcObject?.getVideoTracks?.()[0]?.label).find(Boolean));
    await wait(3000);
    const before = await packetsOf(night.room);
    const usedBefore = await ownPreview();
    await cameraSelect.selectOption({ index: 2 });
    await wait(1500);
    await microphoneSelect.selectOption({ index: 1 });
    await wait(4000);
    const after = await packetsOf(night.room);
    check("the same tracks carry on from the new devices", sameTracks(Object.keys(after).sort(), Object.keys(before).sort()) && Object.keys(before).every((track) => after[track] > before[track] + 50));
    check("the relay was told nothing about it", admin.relay.requests("produce").length === 2 && admin.relay.requests("closeTrack").length === 0);
    const usedAfter = await ownPreview();
    check("the person's own tile shows the new camera", usedAfter !== usedBefore && /fake_device_2/.test(usedAfter ?? ""), `from "${usedBefore}" to "${usedAfter}"`);
    const earlier = await framesDecoded(night.member);
    await wait(3000);
    const later = await framesDecoded(night.member);
    check("the other person goes on decoding the picture", later.every((n, i) => n > earlier[i] + 30));
    const detail = await finish(night, 4);
    check("one camera and one microphone track for the admin", detail.tracks.filter((track) => track.label === "Admin").length === 2);
  },

  screen: async (night) => {
    await night.admin.getByRole("button", { name: "Share a screen or window" }).click();
    const shared = await until(async () => {
      const tracks = (await relay("GET", `/v1/rooms/${night.room}`)).body?.tracks.filter((t) => t.track.origin === "screen") ?? [];
      return tracks.length > 0 ? tracks : false;
    }, 20);
    if (!check("the page published a screen share through the relay", !!shared, shared ? shared.map((t) => `${t.track.source} "${t.track.label}"`).join(", ") : "this browser would not share a screen")) return finish(night);
    await night.member.waitForFunction(() => document.querySelector("section[aria-label=Game] select")?.options.length > 1, null, { timeout: 20000 });
    await night.member.getByLabel("Watch").selectOption({ index: 1 });
    const playing = await until(() => night.member.evaluate(() => {
      const video = document.querySelector(".live-stage video");
      return video && video.videoWidth > 0 && video.currentTime > 0.5 ? `${video.videoWidth}x${video.videoHeight}` : false;
    }), 30);
    check("the other person picks it and it plays", !!playing, String(playing));
    await wait(6000);
    const detail = await finish(night);
    check("the session has the screen's picture under the person's name", detail.tracks.some((track) => track.kind === "game" && track.label === "Admin's screen" && track.width > 0), tracksOf(detail));
    check("and its sound, when the browser gave one", shared.length === 1 || detail.tracks.some((track) => track.label === "Admin's screen audio"));
  },
};

/** The flags a scenario's first browser needs beyond the usual ones. */
const flags = {
  devices: ["--use-fake-device-for-media-stream=device-count=3"],
  screen: ["--auto-select-desktop-capture-source=Entire screen"],
};

const wanted = process.argv.slice(2).length > 0 ? process.argv.slice(2) : Object.keys(scenarios);
for (const name of wanted) {
  if (!scenarios[name]) throw new Error(`no scenario "${name}"; there are: ${Object.keys(scenarios).join(" ")}`);
}
for (const name of wanted) {
  say(`---- ${name}`);
  const night = await twoPeople(flags[name]);
  try {
    await scenarios[name](night);
  } catch (error) {
    check(`${name} ran to its end`, false, String(error).split("\n")[0]);
    // Leave no night behind for the next scenario to walk into, and no frozen relay.
    try {
      docker("unpause", RELAY_CONTAINER);
    } catch {
      // It was not paused.
    }
    await call(night.admin, "/api/live/end", "POST").catch(() => {});
    await wait(3000);
  } finally {
    await night.close();
  }
}
console.log(failures() === 0 ? "\nall passed" : `\n${failures()} failed`);
process.exit(failures());
