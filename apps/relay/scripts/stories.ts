// Real runs of the relay, end to end, against a relay started with
// `scripts/dev.sh up`: a stand-in API, people in headless Chromium, ffmpeg over
// WHIP, and the bucket checked afterwards. Each story prints what happened and
// a line per check; the exit code is the number of checks that failed.
//
//   scripts/test-env.sh scripts/dev.sh up
//   scripts/test-env.sh node scripts/stories.ts night | reload | replace | feed | pause | recorder-kill | relay-restart | sigterm | api-down | seek | obs | all
//   scripts/test-env.sh scripts/dev.sh down
//
// Needs scripts/assets.sh (the media) and `pnpm --filter @smash-clips/relay bundle-page` (the test page) first.
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { livePiecesInRange, type RelayCallback, relayKeys, whipResourcePath } from "@smash-clips/core";
import { withoutInit } from "../src/liveIndex.ts";
import { fileHeader, isRtcp, readRecords, RECORD_OVERHEAD, writeRecord } from "../src/pcap.ts";
import {
  beepAgainstFlash,
  bucket,
  bucketProxy,
  cleanUp,
  closeRoom,
  command,
  docker,
  exited,
  frameHashes,
  getRoom,
  health,
  join,
  matchingRun,
  on,
  openRoom,
  pageToken,
  person,
  pictureOf,
  playedBeeps,
  probe,
  removePeer,
  SAMPLE_OFFER,
  say,
  settings,
  signalUrl,
  sleep,
  StandInApi,
  stats,
  syncEvents,
  whipPost,
  whipPublish,
  whipToken,
  whipUrl,
} from "./lib.ts";

const HERE = new URL("..", import.meta.url).pathname;
const GAME = `${HERE}.tools/media/game.mkv`;
const CAMERA = `${HERE}.tools/media/camera.mjpeg`;
const VOICE = `${HERE}.tools/media/voice.wav`;
if (!existsSync(GAME) || !existsSync(`${HERE}test-page/client.bundle.js`)) {
  console.error("run scripts/assets.sh and `pnpm --filter @smash-clips/relay bundle-page` first");
  process.exit(2);
}

let failures = 0;
const check = (what: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${detail ? `  [${detail}]` : ""}`);
};
const until = async (what: string, test: () => Promise<boolean> | boolean, seconds = 20): Promise<boolean> => {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await test()) return true;
    await sleep(200);
  }
  console.log(`  (gave up waiting for: ${what})`);
  return false;
};
const outDir = (story: string) => {
  const dir = `${HERE}.tools/out/${story}-${Date.now()}`;
  mkdirSync(dir, { recursive: true });
  return dir;
};
const eventsOf = async (who: Parameters<typeof on>[0], event: string) => ((await on(who, "events")) as { at: number; event: string; data: any }[]).filter((e) => e.event === event);

/** Downloads every file `room-closed` lists and says what is in each. */
const fetchRecorded = async (closed: Extract<RelayCallback, { event: "room-closed" }>, dir: string) => {
  const files: { track: (typeof closed.recorded)[number]; path: string; info: ReturnType<typeof probe> }[] = [];
  for (const recorded of closed.recorded) {
    const path = `${dir}/${recorded.track.source}-${recorded.track.id.slice(0, 8)}.mp4`;
    writeFileSync(path, await bucket.get(recorded.file));
    const info = probe(path);
    files.push({ track: recorded, path, info });
    const t = recorded.track;
    console.log(
      `    ${t.run} ${t.peerId.slice(0, 22).padEnd(22)} ${t.source.padEnd(10)} "${t.label}"  ${info.codec} ${info.width ? `${info.width}x${info.height} ` : ""}${info.frames} frames, ${(recorded.lastFrameAtMs - recorded.firstFrameAtMs) / 1000} s from ${new Date(recorded.firstFrameAtMs).toISOString().slice(11, 23)}, ${recorded.bytes} bytes, file starts at ${info.start}, decode errors ${info.decodeErrors}`,
    );
  }
  for (const u of closed.unrecorded) console.log(`    no file: ${u.track.peerId} ${u.track.source} "${u.track.label}": ${u.reason}`);
  return files;
};

const liveParts = async (room: string, trackId: string) => {
  const index = await bucket.liveIndex(room, trackId);
  const parts = new Set(index.pieces.map((p) => p.key.split("/").at(-2)));
  return { index, parts: [...parts] };
};

// ---- the whole story: from PUT to room-closed --------------------------------------------

const night = async (api: StandInApi) => {
  const room = randomUUID();
  const dir = outDir("night");
  say(`story "night": room ${room}; files in ${dir}`);

  say("before the room is open");
  check("a command without a signature is refused with 401", (await command("PUT", `/v1/rooms/${room}`, { sign: false })).status === 401);
  check("a command signed with another secret is refused with 401", (await command("PUT", `/v1/rooms/${room}`, { secret: "x".repeat(40) })).status === 401);
  check("a room that is not a UUID is refused with 400", (await command("PUT", "/v1/rooms/not-a-uuid")).status === 400);
  check("GET of a room the relay does not have is 404", (await getRoom(room)).status === 404);
  check("WHIP into a room that is not open is 404", (await whipPost(await whipToken(room, "user-x", "X", randomUUID(), "Switch"), SAMPLE_OFFER)).status === 404);
  const alice = await person(api, "alice", { cameraFile: CAMERA, microphoneFile: VOICE });
  const bob = await person(api, "bob", { cameraFile: CAMERA });
  const restartsBefore = (await stats()).recorder.restarts;
  check("a page cannot join a room that is not open (no-room)", (await on(alice, "tryJoin", signalUrl(), { version: 1, token: await pageToken(room, "user-alice", "alice") })).refused === "no-room");

  say("the API opens the room");
  const opened = await openRoom(room);
  check("PUT answers 200 with the room open", opened.status === 200 && opened.body.state === "open" && opened.body.peers.length === 0, JSON.stringify(opened.body).slice(0, 120));
  const again = await openRoom(room);
  check("a second PUT leaves the room as it is", again.status === 200 && again.body.openedAtMs === opened.body.openedAtMs);
  const healthy = await health();
  check("health is not signed, says the recorder runs, and carries the relay's clock", healthy.recorder === "running" && Math.abs(healthy.nowMs - Date.now()) < 2000);

  say("tokens that must be refused");
  const refused = async (data: Record<string, unknown>) => (await on(alice, "tryJoin", signalUrl(), data)).refused;
  check("another protocol version: version", (await refused({ version: 2, token: await pageToken(room, "user-alice", "alice") })) === "version");
  check("an expired token: expired", (await refused({ version: 1, token: await pageToken(room, "user-alice", "alice", { lifeSeconds: -5 }) })) === "expired");
  check("a token signed with another secret: unauthorized", (await refused({ version: 1, token: await pageToken(room, "user-alice", "alice", { secret: "y".repeat(40) }) })) === "unauthorized");
  check("a WHIP token on the socket: unauthorized", (await refused({ version: 1, token: await whipToken(room, "user-alice", "alice", randomUUID(), "x") })) === "unauthorized");
  check("an unknown resume key: unauthorized", (await refused({ version: 1, resume: "nope" })) === "unauthorized");
  check("neither token nor resume: invalid", (await refused({ version: 1 })) === "invalid");
  check("a request before join: not-joined", (await on(alice, "tryFirst", signalUrl(), "ping")).refused === "not-joined");

  say("alice and bob join, publish a camera and a microphone, and watch each other");
  const aliceJoined = await join(alice, room);
  check("alice's snapshot holds herself alone", aliceJoined.peers === 1 && aliceJoined.peerId === "user-alice", JSON.stringify(aliceJoined));
  const aliceTracks = await on(alice, "publishCameraAndMic");
  check("the camera is sent in two sizes", aliceTracks.cameraEncodings === 2);
  await api.waitFor("track-started", (c) => c.track.id === aliceTracks.camera);
  const started = await api.waitFor("track-started", (c) => c.track.id === aliceTracks.mic);
  check("track-started carries the track's facts and where its media is", started.track.label === "alice" && started.track.codec.mimeType === "audio/opus" && started.storage.manifest === relayKeys.manifest(room, aliceTracks.mic), JSON.stringify(started.track.codec));
  const bobJoined = await join(bob, room);
  const bobState = await on(bob, "state");
  check("bob's snapshot holds alice with her two tracks, and himself", bobJoined.peers === 2 && bobState.peers.find((p: any) => p.id === "user-alice")?.tracks.length === 2 && bobState.peers.some((p: any) => p.id === "user-bob"));
  check("alice is told bob joined", (await eventsOf(alice, "peerJoined")).some((e) => e.data.peer.id === "user-bob" && e.data.peer.name === "bob"));
  const bobTracks = await on(bob, "publishCameraAndMic");
  await until("alice hears of bob's tracks", async () => (await eventsOf(alice, "trackStarted")).length === 2);
  check("alice is told of bob's two tracks, and bob is not told of his own", (await eventsOf(alice, "trackStarted")).length === 2 && (await eventsOf(bob, "trackStarted")).length === 0);
  check("each watches the other's two tracks", (await on(alice, "watchAll")) === 2 && (await on(bob, "watchAll")) === 2);

  say("permissions from the token");
  const carol = await person(api, "carol");
  await join(carol, room, { publish: [], watch: true });
  check("a watch-only token may not publish a camera (forbidden)", (await on(carol, "tryProduce", "camera", "device", "video")).refused === "forbidden");
  check("and may watch", (await on(carol, "watchAll")) === 4);
  const dave = await person(api, "dave");
  await join(dave, room, { publish: ["mic"], watch: false });
  check("a token without watch may not consume (forbidden)", (await on(dave, "tryWatch", aliceTracks.camera)).refused === "forbidden");
  check("a token for the microphone alone may not publish a game (forbidden)", (await on(dave, "tryProduce", "game", "screen", "video")).refused === "forbidden");
  check("a capture card's sound is refused (invalid)", (await on(alice, "tryProduce", "game-audio", "device", "audio")).refused === "invalid");
  check("origin obs from a page is refused (invalid)", (await on(alice, "tryProduce", "game", "obs", "video")).refused === "invalid");
  check("a camera that says it is sound is refused (invalid)", (await on(alice, "tryProduce", "camera", "device", "audio")).refused === "invalid");
  check("a track that does not exist: not-found", (await on(bob, "tryWatch", randomUUID())).refused === "not-found");
  await on(dave, "leave");

  say("a game feed over WHIP (30 s of a real game, copied, as OBS would send it) and the sync source on two more");
  const feedId = randomUUID();
  const sentAt = Date.now();
  const game = whipPublish(GAME, await whipToken(room, "user-alice", "alice", feedId, "Switch"), { loop: false, quiet: true });
  const sync = syncSource(await whipToken(room, "user-bob", "bob", randomUUID(), "Sync1"), await whipToken(room, "user-carol", "carol", randomUUID(), "Sync2"), 25);
  const feedPeer = `feed:user-alice:${feedId}`;
  await until("bob hears of the feed", async () => (await eventsOf(bob, "trackStarted")).filter((e) => e.data.track.peerId === feedPeer).length === 2);
  const feedJoined = (await eventsOf(bob, "peerJoined")).find((e) => e.data.peer.id === feedPeer);
  check("the feed is a peer of kind feed with its owner's name", feedJoined?.data.peer.kind === "feed" && feedJoined?.data.peer.name === "alice" && feedJoined?.data.peer.userId === "user-alice");
  const feedTracks = (await eventsOf(bob, "trackStarted")).filter((e) => e.data.track.peerId === feedPeer).map((e) => e.data.track);
  const gameVideo = feedTracks.find((t: any) => t.source === "game");
  const gameAudio = feedTracks.find((t: any) => t.source === "game-audio");
  check("its tracks are game and game-audio from obs, labelled by the token", gameVideo?.origin === "obs" && gameVideo?.label === "Switch" && gameVideo?.feed === "Switch" && gameAudio?.label === "Switch audio", JSON.stringify(feedTracks.map((t: any) => [t.source, t.origin, t.label])));
  await on(bob, "watch", gameVideo);

  say("the room as the API can ask for it");
  const state = await getRoom(room);
  console.log(`    peers: ${state.body.peers.map((p: any) => `${p.id.slice(0, 24)}(${p.kind},${p.tracks.length})`).join(" ")}`);
  check("GET room lists every peer and every live track's facts", state.status === 200 && state.body.peers.length >= 5 && state.body.tracks.length >= 8 && state.body.tracks.every((t: any) => t.storage.liveIndex && t.track.run === state.body.run));

  say("speaking, pausing, layers");
  check("bob is told alice is speaking (her microphone is a steady tone)", await until("speaking", async () => (await eventsOf(bob, "speaking")).some((e) => e.data.peerIds.includes("user-alice")), 15));
  await on(alice, "pause", aliceTracks.camera);
  check("bob is told alice's camera is paused", await until("trackPaused", async () => (await eventsOf(bob, "trackPaused")).some((e) => e.data.trackId === aliceTracks.camera && e.data.paused === true), 5));
  await sleep(2000);
  await on(alice, "unpause", aliceTracks.camera);
  check("and that it is on again; alice is not told of her own", (await until("trackPaused off", async () => (await eventsOf(bob, "trackPaused")).some((e) => e.data.paused === false), 5)) && (await eventsOf(alice, "trackPaused")).length === 0);
  // What "full size" is, is the sender's business: Chromium sends less than 1280 wide when it is short of CPU or bandwidth.
  const widthOf = async () => ((await on(bob, "received")) as any[]).find((r) => r.id === aliceTracks.camera)?.width;
  const sentWidths = async () => ((await on(alice, "sent")) as any[]).filter((r) => r.kind === "video").map((r) => r.width).sort((a, b) => a - b);
  await until("alice sends both layers", async () => (await sentWidths()).filter(Boolean).length === 2, 20);
  const [smallSent, fullSent] = await sentWidths();
  const gotFull = await until("bob decodes alice's camera at full size", async () => (await widthOf()) === fullSent, 20);
  await on(bob, "preferLayer", aliceTracks.camera, 0);
  const gotSmall = await until("the small layer", async () => (await widthOf()) === smallSent, 15);
  await on(bob, "preferLayer", aliceTracks.camera, 1);
  const backToFull = await until("the full layer again", async () => (await widthOf()) === (await sentWidths())[1], 15);
  check("setPreferredLayers 0 gives bob the quarter-size layer and 1 the full one", gotFull && gotSmall && backToFull && fullSent === 4 * smallSent, `alice sends ${smallSent} and ${fullSent} wide; bob decoded ${fullSent} -> ${smallSent} -> ${await widthOf()}`);

  say("a capture card is added and stopped");
  const card = await on(alice, "publishCaptureCard", "Switch 2");
  check("everyone else is told of a game feed called what she typed", await until("capture card", async () => (await eventsOf(bob, "trackStarted")).some((e) => e.data.track.id === card && e.data.track.label === "Switch 2" && e.data.track.source === "game" && e.data.track.origin === "device"), 5));
  await sleep(6000);
  await on(alice, "stop", card);
  check("and that it ended", await until("trackEnded", async () => (await eventsOf(bob, "trackEnded")).some((e) => e.data.trackId === card), 5));
  check("the API is told it was stopped", (await api.waitFor("track-ended", (c) => c.trackId === card)).reason === "stopped");

  say("reading a time range of the game feed while the night goes on");
  let index = await bucket.liveIndex(room, gameVideo.id);
  await until("five pieces of the game feed in its index", async () => (index = await bucket.liveIndex(room, gameVideo.id)).pieces.filter((p) => !p.init).length >= 5, 30);
  // From half a second into the second piece, for three seconds (a piece is one to two seconds of a game feed).
  const fromMs = index.pieces.filter((p) => !p.init)[1]!.pts! / 1e6 + 500;
  const inRange = livePiecesInRange(index.pieces, fromMs, fromMs + 3000);
  const init = index.pieces.find((p) => p.init)!;
  const bodies = [await bucket.get(init.key), ...(await Promise.all(inRange.map(async (p) => withoutInit(await bucket.get(p.key)))))];
  writeFileSync(`${dir}/live-range.mp4`, Buffer.concat(bodies));
  const range = probe(`${dir}/live-range.mp4`);
  const alone = `${dir}/live-piece.m4s`;
  writeFileSync(alone, await bucket.get(inRange[0]!.key));
  check(
    "three seconds of it come back from the live pieces, and one piece plays by itself",
    inRange.length >= 2 && inRange.length <= 4 && range.frames >= 180 && range.decodeErrors === 0 && probe(alone).frames > 0 && Math.abs(range.start * 1000 - inRange[0]!.pts! / 1e6) < 5,
    `${index.pieces.length} pieces listed ${Math.round((Date.now() - sentAt) / 1000)} s in; ${inRange.length} in range; ${range.frames} frames starting at Unix ${range.start}; index says ${inRange[0]!.pts! / 1e9}`,
  );

  say("the game feed ends by itself (ffmpeg stops and sends DELETE)");
  await exited(game);
  await exited(sync);
  check("the API is told the feed's tracks stopped", (await api.waitFor("track-ended", (c) => c.trackId === gameVideo.id)).reason === "stopped");
  check("bob is told the feed left", await until("peerLeft", async () => (await eventsOf(bob, "peerLeft")).some((e) => e.data.peerId === feedPeer), 5));
  const layers = (await stats()).rooms.find((r: any) => r.room === room)?.tracks.find((t: any) => t.id === aliceTracks.camera)?.layers;
  console.log(`    alice's camera as mediasoup receives it: ${JSON.stringify(layers)}`);

  say("the API closes the room");
  const closing = await closeRoom(room);
  check("close answers 202 with the room closing", closing.status === 202 && closing.body.state === "closing");
  check("everyone is told the night ended and their socket is closed", await until("ended", async () => (await eventsOf(alice, "ended")).some((e) => e.data.reason === "closed") && (await on(bob, "state")).socketOpen === false, 5));
  check("a closing room cannot be opened again (409)", (await openRoom(room)).status === 409);
  check("OBS's retries get 404", (await whipPost(await whipToken(room, "user-alice", "alice", feedId, "Switch"), SAMPLE_OFFER)).status === 404);
  const resumed = await on(alice, "resume");
  check("a resume for the closed room is answered no-room, not unauthorized", resumed.resumed === false && resumed.refused === "no-room", JSON.stringify(resumed));
  const closed = await api.waitFor("room-closed", (c) => c.room === room, 120);
  say(`room-closed arrived ${((Date.now() - closed.closedAtMs) / 1000).toFixed(1)} s after the close`);
  const endedReasons = api.of("track-ended", room).filter((c) => [aliceTracks.camera, aliceTracks.mic, bobTracks.camera, bobTracks.mic].includes(c.trackId)).map((c) => c.reason);
  check("the tracks still live ended with reason room-closed", endedReasons.length === 4 && endedReasons.every((r) => r === "room-closed"), endedReasons.join(","));
  const files = await fetchRecorded(closed, dir);
  check("every track that sent media is a file, and none failed", closed.recorded.length === 11 && closed.unrecorded.length === 0, `${closed.recorded.length} recorded, ${closed.unrecorded.length} unrecorded`);
  check("no file has a decode error, and every file starts at zero", files.every((f) => f.info.decodeErrors === 0 && f.info.start === 0));
  check("recorded.json is the callback's body", JSON.stringify(await bucket.json(relayKeys.recorded(room))) === JSON.stringify(closed));
  const cameraFile = files.find((f) => f.track.track.id === aliceTracks.camera)!;
  // How many frames of each width a file has. A simulcast camera's small layer reaches the relay a moment before its
  // full one; the packet log waits for the full one (`FullSizeGate`), so the file must not open with the small size
  // (the site reads a track's size from the file's header, D45). A few small frames may follow a pause.
  // The full layer itself changes size when Chromium is short of CPU (1280, 960, 640 wide): all of those are the full layer.
  const sizes = (path: string) => {
    const counts = new Map<string, number>();
    for (const line of execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=width", "-of", "csv=p=0", path]).toString().split("\n")) if (line.trim()) counts.set(line.trim(), (counts.get(line.trim()) ?? 0) + 1);
    return counts;
  };
  const show = (counts: Map<string, number>) => [...counts].map(([width, n]) => `${n} at ${width}`).join(", ");
  const logSizes = sizes(cameraFile.path);
  const headerWidth = probe(cameraFile.path).width ?? 0;
  check("a simulcast camera's file opens at its full size, not the small layer's", headerWidth > smallSent, `the file's header says ${headerWidth} wide; the small layer is ${smallSent}`);
  check("the packet log holds a simulcast camera's full-size layer (after the first moment, when only the small one has arrived)", (logSizes.get(String(smallSent)) ?? 0) <= 45 && [...logSizes.keys()].some((width) => Number(width) > smallSent), `frames by width: ${show(logSizes)}; ${Math.round((cameraFile.track.bytes * 8) / ((cameraFile.track.lastFrameAtMs - cameraFile.track.firstFrameAtMs) / 1000) / 1000)} kbit/s over the file`);
  // Its first moment is not recorded, so the file starts later than the track, and `firstFrameAtMs` (from which the
  // site places the file) says so: the file's own length is last frame minus first (D46).
  const unrecordedMs = cameraFile.track.firstFrameAtMs - cameraFile.track.track.startedAtMs;
  const spanSeconds = (cameraFile.track.lastFrameAtMs - cameraFile.track.firstFrameAtMs) / 1000;
  check(
    "a simulcast camera's file starts at its first recorded frame, and firstFrameAtMs says when that was",
    unrecordedMs > 200 && unrecordedMs < 5000 && Math.abs(cameraFile.info.duration - spanSeconds) < 0.1,
    `first frame ${(unrecordedMs / 1000).toFixed(2)} s after the camera was published; file ${cameraFile.info.duration.toFixed(2)} s, last minus first frame ${spanSeconds.toFixed(2)} s`,
  );
  const liveCamera = await joinLive(room, aliceTracks.camera, `${dir}/live-camera.mp4`);
  const liveSizes = sizes(`${dir}/live-camera.mp4`);
  check("and so do the live pieces", (liveSizes.get(String(smallSent)) ?? 0) <= 45 && [...liveSizes.keys()].some((width) => Number(width) > smallSent), `frames by width: ${show(liveSizes)}; ${liveCamera.frames} frames, decode errors ${liveCamera.decodeErrors}`);

  say("the game feed's file against what was sent");
  const gameFile = files.find((f) => f.track.track.id === gameVideo.id)!;
  const sentVideo = frameHashes(GAME, "video");
  const video = matchingRun(sentVideo, frameHashes(gameFile.path, "video"));
  check("every frame sent is in the file, bit for bit, in order", video.matched === 1800 && gameFile.info.frames === 1800 && video.offset === 0 && video.skipped === 0, `${video.matched} of ${gameFile.info.frames} frames identical to the source from its frame ${video.offset}; 1800 were sent`);
  const audioFile = files.find((f) => f.track.track.id === gameAudio.id)!;
  const audio = matchingRun(frameHashes(GAME, "audio"), frameHashes(audioFile.path, "audio"));
  // Sound has no retransmission: a packet the machine drops between ffmpeg and the relay is gone (seen when the machine is busy).
  check("and every packet of its sound that arrived (at most three lost on the way)", audio.foreign === 0 && audio.offset === 0 && audio.matched === audioFile.info.frames && audio.skipped <= 3 && audio.matched >= 1497, `${audio.matched} of ${audioFile.info.frames} Opus packets identical; ${audio.skipped} of the 1501 sent never arrived`);
  check("picture and sound of the feed start within 30 ms of each other", Math.abs(gameFile.track.firstFrameAtMs - audioFile.track.firstFrameAtMs) <= 30, `${gameFile.track.firstFrameAtMs - audioFile.track.firstFrameAtMs} ms`);
  const liveGame = await joinLive(room, gameVideo.id, `${dir}/live-game.mp4`);
  const live = matchingRun(sentVideo, frameHashes(`${dir}/live-game.mp4`, "video"));
  console.log(`    the live pieces of the same feed: ${liveGame.frames} frames, ${live.matched} identical to the source from its frame ${live.offset}, decode errors ${liveGame.decodeErrors}`);

  say("sync: one instant published on two WHIP connections, placed by each file's first-frame time");
  const syncFiles = files.filter((f) => f.track.track.label.startsWith("Sync"));
  const syncOut = execFileSync("python3", [`${HERE}scripts/sync-times.py`, ...syncFiles.map((f) => `${f.path}@${f.track.firstFrameAtMs / 1000}`)]).toString();
  console.log(syncOut.split("\n").map((l) => `    ${l}`).join("\n"));
  const offsets = [...syncOut.matchAll(/^\s*([+-][\d.]+)\s+\S+$/gm)].map((m) => Number(m[1]));
  check("flashes and beeps land within 15 ms of each other across the four files", offsets.length === 4 && Math.max(...offsets) - Math.min(...offsets) <= 15, `spread ${(Math.max(...offsets) - Math.min(...offsets)).toFixed(1)} ms`);

  say("close, sent again");
  const before = api.of("room-closed", room).length;
  check("a second close is answered 202", (await closeRoom(room)).status === 202);
  check("and room-closed is sent again from recorded.json, the same fact", (await until("second room-closed", () => api.of("room-closed", room).length === before + 1, 20)) && JSON.stringify(api.of("room-closed", room).at(-1)!.recorded) === JSON.stringify(closed.recorded) && api.of("room-closed", room).at(-1)!.id === closed.id);
  check("a finished room cannot be opened again (409)", (await openRoom(room)).status === 409);

  say("a room nobody published in closes empty");
  const empty = randomUUID();
  await openRoom(empty);
  await closeRoom(empty);
  const emptyClosed = await api.waitFor("room-closed", (c) => c.room === empty, 20);
  check("room-closed with nothing recorded", emptyClosed.recorded.length === 0 && emptyClosed.unrecorded.length === 0);

  console.log("  callbacks the API received for this room:");
  for (const line of api.summary(room)) console.log(`    ${line}`);
  check("no callback had a bad signature or could not be read", api.badSignatures === 0 && api.undecodable === 0);
  const recorderNow = (await stats()).recorder;
  check("the recorder ran through the night without restarting, and no upload failed", recorderNow.restarts === restartsBefore && recorderNow.failedUploads === 0, JSON.stringify(recorderNow));
  for (const who of [alice, bob, carol, dave]) who.kill();
};

/** The sync test source on two WHIP connections from one ffmpeg: a white frame and a beep at the start of every second. */
const syncSource = (token1: string, token2: string, seconds: number) => {
  const encode = (token: string) => [
    "-map", "0:v", "-map", "1:a", "-t", String(seconds), "-c:v", "libx264", "-profile:v", "main", "-preset", "veryfast", "-tune", "zerolatency", "-bf", "0",
    "-x264-params", "keyint=30:min-keyint=30:scenecut=0", "-b:v", "1M", "-pix_fmt", "yuv420p", "-c:a", "libopus", "-b:a", "96k", "-f", "whip", "-authorization", token, whipUrl(),
  ];
  const child = spawn(
    "ffmpeg",
    [
      "-v", "error", "-re", "-readrate_initial_burst", "0.01",
      "-f", "lavfi", "-i", "color=black:s=1280x720:r=30,drawbox=enable='lt(mod(t\\,1)\\,0.03)':color=white:t=fill",
      "-f", "lavfi", "-i", "aevalsrc='0.8*sin(2*PI*1000*t)*lt(mod(t\\,1)\\,0.03)':s=48000:c=stereo",
      ...encode(token1), ...encode(token2),
    ],
    { stdio: ["ignore", "ignore", "ignore"] },
  );
  process.on("exit", () => child.kill("SIGKILL"));
  return child;
};

/** A track's live pieces joined into one file (each part's init once), and what is in it. */
const joinLive = async (room: string, trackId: string, path: string) => {
  const { index } = await liveParts(room, trackId);
  const bodies: Buffer[] = [];
  for (const piece of index.pieces) {
    if (piece.init) {
      if (bodies.length === 0) bodies.push(await bucket.get(piece.key));
      continue;
    }
    bodies.push(withoutInit(await bucket.get(piece.key)));
  }
  writeFileSync(path, Buffer.concat(bodies));
  return probe(path);
};

// ---- a page that loses its socket, reloads, or closes ----------------------------------------

const reload = async (api: StandInApi) => {
  const room = randomUUID();
  say(`story "reload": room ${room}`);
  await openRoom(room);
  const alice = await person(api, "alice");
  const bob = await person(api, "bob");
  await join(bob, room);
  await join(alice, room);
  const tracks = await on(alice, "publishCameraAndMic");
  await api.waitFor("track-started", (c) => c.track.id === tracks.mic);

  say("the socket drops and comes back within the grace time");
  await on(alice, "dropSocket");
  await sleep(5000);
  const resumed = await on(alice, "resume");
  const self = (await on(alice, "state")).peers.find((p: any) => p.id === "user-alice");
  check("the resume key takes the peer over on a new socket", resumed.resumed === true);
  check("the fresh snapshot holds alice herself with her two tracks, same ids", self?.name === "alice" && self?.tracks.length === 2 && self.tracks.some((t: any) => t.id === tracks.camera) && self.tracks.some((t: any) => t.id === tracks.mic));
  check("nobody was told she left, and no track ended", (await eventsOf(bob, "peerLeft")).length === 0 && api.of("track-ended", room).length === 0);
  const packets = async () => (await stats()).rooms.find((r: any) => r.room === room).tracks.find((t: any) => t.id === tracks.camera).packets;
  const p1 = await packets();
  await sleep(1500);
  check("her camera kept arriving all along", (await packets()) > p1 + 50);

  say("the socket drops and stays away beyond the grace time (15 s)");
  const droppedAt = Date.now();
  await on(alice, "dropSocket");
  check("bob is told she left only after the grace time", (await until("peerLeft", async () => (await eventsOf(bob, "peerLeft")).some((e) => e.data.peerId === "user-alice"), 25)) && Date.now() - droppedAt >= 14_000, `${((Date.now() - droppedAt) / 1000).toFixed(1)} s after the drop`);
  const lost = await api.waitFor("track-ended", (c) => c.trackId === tracks.camera);
  check("her tracks ended with reason lost", lost.reason === "lost" && api.of("track-ended", room).length === 2);
  const late = await on(alice, "resume");
  check("the key no longer works (unauthorized): the page reports lost", late.resumed === false && late.refused === "unauthorized", JSON.stringify(late));
  check("the room has not emptied: bob is still there", api.of("room-emptied", room).length === 0);

  say("she reloads the page: a new token, a new join (pagehide sends leave on the way out)");
  await join(alice, room);
  const second = await on(alice, "publishCameraAndMic");
  await api.waitFor("track-started", (c) => c.track.id === second.mic);
  const reloadedAt = Date.now();
  await alice.page.reload();
  const left = await api.waitFor("track-ended", (c) => c.trackId === second.camera, 10);
  check("a reload's leave ends her tracks at once with reason left, no grace time", left.reason === "left" && Date.now() - reloadedAt < 5000, `${Date.now() - reloadedAt} ms after the reload`);
  await join(alice, room);
  const third = await on(alice, "publishCameraAndMic");
  check("the reloaded page joins again with new tracks", third.camera !== second.camera && (await until("bob sees her again", async () => (await on(bob, "state")).peers.some((p: any) => p.id === "user-alice" && p.tracks.length === 2), 5)));

  say("leave followed at once by the socket closing");
  const goneAt = Date.now();
  await on(alice, "leaveAbruptly");
  const abrupt = await api.waitFor("track-ended", (c) => c.trackId === third.camera, 10);
  check("is a clean leave: reason left, at once", abrupt.reason === "left" && Date.now() - goneAt < 3000, `${Date.now() - goneAt} ms`);

  say("the last one leaves");
  await on(bob, "leave");
  const emptied = await api.waitFor("room-emptied", (c) => c.room === room, 10);
  check("the API is told the room emptied, and the room stays open", emptied.emptiedAtMs > 0 && (await getRoom(room)).body.state === "open" && (await getRoom(room)).body.peers.length === 0);
  await closeRoom(room);
  await api.waitFor("room-closed", (c) => c.room === room, 60);
  alice.kill();
  bob.kill();
};

// ---- a long pause: the file keeps the gap ---------------------------------------------

/** Where a file's media sits on its own timeline: every packet's time, in order. */
const packetTimes = (path: string): number[] =>
  execFileSync("ffprobe", ["-v", "error", "-show_entries", "packet=pts_time", "-of", "csv=p=0", path], { maxBuffer: 1 << 28 })
    .toString()
    .split("\n")
    .filter((line) => line.trim())
    .map(Number);

/**
 * A microphone muted and a camera switched off for half a minute, then on
 * again. A browser carries its RTP clock on through the pause, so the
 * timestamps jump by its length. The first joined runs (D45) showed the
 * converter starting such a track's time over after the jump: the file was
 * as long as its media, not as long as the track, and everything after the
 * pause sat on top of the start.
 */
const pause = async (api: StandInApi) => {
  const room = randomUUID();
  const dir = outDir("pause");
  say(`story "pause": room ${room}`);
  await openRoom(room);
  const alice = await person(api, "alice", { cameraFile: CAMERA, microphoneFile: VOICE });
  await join(alice, room);
  const tracks = await on(alice, "publishCameraAndMic");
  await api.waitFor("track-started", (c) => c.track.id === tracks.mic);
  await sleep(8000);
  say("the microphone is muted and the camera switched off, for 30 s");
  await on(alice, "pause", tracks.mic);
  await on(alice, "pause", tracks.camera);
  await sleep(30_000);
  await on(alice, "unpause", tracks.mic);
  await on(alice, "unpause", tracks.camera);
  await sleep(8000);
  await closeRoom(room);
  const closed = await api.waitFor("room-closed", (c) => c.room === room, 60);
  const files = await fetchRecorded(closed, dir);
  check("both tracks became files", files.length === 2 && closed.unrecorded.length === 0);
  for (const file of files) {
    const what = file.track.track.source;
    const span = (file.track.lastFrameAtMs - file.track.firstFrameAtMs) / 1000;
    const times = packetTimes(file.path);
    const backwards = times.filter((t, i) => i > 0 && t < times[i - 1]! - 0.001).length;
    const gaps = times.map((t, i) => (i > 0 ? t - times[i - 1]! : 0)).filter((gap) => gap > 5);
    check(`the ${what}'s file is as long as the track was, pause included`, Math.abs(file.info.duration - span) < 0.5 && span > 44, `the file is ${file.info.duration.toFixed(2)} s; first to last frame ${span.toFixed(2)} s`);
    check(`the ${what}'s time never runs backwards, and has one gap, of the pause's length`, backwards === 0 && gaps.length === 1 && Math.abs(gaps[0]! - 30) < 3, `${backwards} packets before their predecessor; gaps over 5 s: ${gaps.map((gap) => gap.toFixed(2)).join(", ") || "none"}`);
    check(`the ${what} decodes without error`, file.info.decodeErrors === 0);
  }
  alice.kill();
};

// ---- a second join takes the first one's place ---------------------------------------------------

const replace = async (api: StandInApi) => {
  const room = randomUUID();
  say(`story "replace": room ${room}`);
  await openRoom(room);
  const bob = await person(api, "bob");
  await join(bob, room);
  const first = await person(api, "alice");
  await join(first, room);
  const tracks = await on(first, "publishCameraAndMic");
  await api.waitFor("track-started", (c) => c.track.id === tracks.mic);
  const second = await person(api, "alice"); // the same user in another browser
  await join(second, room);
  check("the first tab is told `elsewhere` and its socket is closed", await until("ended", async () => (await eventsOf(first, "ended")).some((e) => e.data.reason === "elsewhere") && (await on(first, "state")).socketOpen === false, 5));
  const order = ((await on(bob, "events")) as any[]).filter((e) => (e.event === "peerLeft" && e.data.peerId === "user-alice") || (e.event === "peerJoined" && e.data.peer.id === "user-alice")).map((e) => e.event);
  check("the others see her leave and join again, in that order", order.join(",") === "peerJoined,peerLeft,peerJoined", order.join(","));
  const ended = await api.waitFor("track-ended", (c) => c.trackId === tracks.camera);
  check("the old tracks ended with reason replaced", ended.reason === "replaced" && api.of("track-ended", room).every((c) => c.reason === "replaced"));
  check("the first tab's resume key no longer works", (await on(first, "resume")).refused === "unauthorized");
  check("the room has her once", (await getRoom(room)).body.peers.filter((p: any) => p.userId === "user-alice").length === 1);
  const again = await on(second, "publishCameraAndMic");
  check("the second tab publishes", (await api.waitFor("track-started", (c) => c.track.id === again.camera)).track.peerId === "user-alice");

  say("the API removes a person");
  check("DELETE peer answers 204", (await removePeer(room, "user-alice")).status === 204);
  check("she is told `removed`", await until("removed", async () => (await eventsOf(second, "ended")).some((e) => e.data.reason === "removed"), 5));
  check("her tracks ended with reason removed", (await api.waitFor("track-ended", (c) => c.trackId === again.camera)).reason === "removed");
  check("DELETE of a peer that is not there is 204 too", (await removePeer(room, "user-nobody")).status === 204);
  await closeRoom(room);
  await api.waitFor("room-closed", (c) => c.room === room, 60);
  for (const who of [bob, first, second]) who.kill();
};

// ---- OBS's feed: replaced, removed, refused -----------------------------------------------------

const feed = async (api: StandInApi) => {
  const room = randomUUID();
  say(`story "feed": room ${room}`);
  await openRoom(room);
  const bob = await person(api, "bob");
  await join(bob, room);
  const feedId = randomUUID();
  const token = await whipToken(room, "user-alice", "alice", feedId, "Switch");
  const peerId = `feed:user-alice:${feedId}`;

  check("no bearer: 401", (await whipPost(undefined, SAMPLE_OFFER)).status === 401);
  check("a page token as the stream key: 401", (await whipPost(await pageToken(room, "user-alice", "alice"), SAMPLE_OFFER)).status === 401);
  check("an offer with neither Opus nor H.264: 400", (await whipPost(token, SAMPLE_OFFER.replace("opus/48000/2", "PCMU/8000").replace("H264/90000", "VP8/90000"))).status === 400);

  const one = whipPublish(GAME, token, { quiet: true });
  const firstStarted = await api.waitFor("track-started", (c) => c.track.peerId === peerId && c.track.source === "game");
  await sleep(4000);
  say("OBS reconnects with the same key while the first connection is still up");
  const two = whipPublish(GAME, token, { quiet: true });
  const replaced = await api.waitFor("track-ended", (c) => c.trackId === firstStarted.track.id);
  check("the old tracks ended with reason replaced", replaced.reason === "replaced");
  const secondStarted = await api.waitFor("track-started", (c) => c.track.peerId === peerId && c.track.source === "game" && c.track.id !== firstStarted.track.id);
  const seen = ((await on(bob, "events")) as any[]).filter((e) => (e.event === "peerLeft" && e.data.peerId === peerId) || (e.event === "peerJoined" && e.data.peer.id === peerId)).map((e) => e.event);
  check("the room saw the feed leave and join again", seen.join(",") === "peerJoined,peerLeft,peerJoined", seen.join(","));
  one.kill("SIGKILL");
  await sleep(3000);

  say("the API removes the feed");
  check("DELETE peer answers 204", (await removePeer(room, peerId)).status === 204);
  check("its tracks ended with reason removed", (await api.waitFor("track-ended", (c) => c.trackId === secondStarted.track.id)).reason === "removed");
  check("bob is told it left", await until("peerLeft", async () => (await eventsOf(bob, "peerLeft")).filter((e) => e.data.peerId === peerId).length === 2, 5));
  two.kill("SIGKILL");
  check("the same stream key is now refused with 403", (await whipPost(token, SAMPLE_OFFER)).status === 403);
  const retry = whipPublish(GAME, token, { quiet: true });
  const code = await exited(retry);
  check("ffmpeg with that key gives up", code !== 0, `exit ${code}`);
  check("no new track came of it", api.of("track-started", room).filter((c) => c.track.peerId === peerId).length === 4);

  say("another feed of the same person is not affected; DELETE and PATCH on its resource");
  const other = await whipPost(await whipToken(room, "user-alice", "alice", randomUUID(), "PC"), SAMPLE_OFFER);
  check("POST answers 201 with a Location under /v1/whip/", other.status === 201 && (other.location ?? "").startsWith(whipResourcePath("").slice(0, -1)), String(other.location));
  const otherToken = await whipToken(room, "user-alice", "alice", randomUUID(), "PC2");
  const third = await whipPost(otherToken, SAMPLE_OFFER);
  const patch = await fetch(`${settings.relayUrl}${third.location}`, { method: "PATCH", headers: { authorization: `Bearer ${otherToken}`, "content-type": "application/trickle-ice-sdpfrag" }, body: "" });
  check("PATCH (trickle ICE) answers 204", patch.status === 204);
  const del = () => fetch(`${settings.relayUrl}${third.location}`, { method: "DELETE", headers: { authorization: `Bearer ${otherToken}` } }).then((r) => r.status);
  check("DELETE answers 200, and 200 again when it is already gone", (await del()) === 200 && (await del()) === 200);
  check("a feed stopped by DELETE ended with reason stopped", (await api.waitFor("track-ended", (c) => api.of("track-started", room).some((s) => s.track.id === c.trackId && s.track.label === "PC2"))).reason === "stopped");
  await closeRoom(room);
  const closed = await api.waitFor("room-closed", (c) => c.room === room, 60);
  console.log(`    room-closed: ${closed.recorded.length} files; without one: ${closed.unrecorded.map((u) => `"${u.track.label}": ${u.reason}`).join("; ")}`);
  check("feeds that never sent media are listed as unrecorded, with the reason", closed.unrecorded.filter((u) => u.reason === "no media arrived").length === 4);
  bob.kill();
};

// ---- the recorder dies mid-night ----------------------------------------------------------------

const recorderKill = async (api: StandInApi) => {
  const room = randomUUID();
  const dir = outDir("recorder-kill");
  say(`story "recorder-kill": room ${room}`);
  await openRoom(room);
  const alice = await person(api, "alice", { cameraFile: CAMERA });
  await join(alice, room);
  const tracks = await on(alice, "publishCameraAndMic");
  const game = whipPublish(GAME, await whipToken(room, "user-alice", "alice", randomUUID(), "Switch"), { loop: false, quiet: true });
  const gameStarted = await api.waitFor("track-started", (c) => c.room === room && c.track.source === "game");
  await sleep(12_000);
  const before = (await stats()).recorder;
  say(`killing the recorder (pid ${before.pid} in the container)`);
  const killedAt = Date.now();
  docker("exec", settings.container, "sh", "-c", `kill -9 ${before.pid}`);
  const states: string[] = [];
  await until("the recorder back", async () => {
    const state = (await health()).recorder;
    if (states.at(-1) !== state) states.push(state);
    return state === "running" && states.includes("restarting");
  }, 10);
  check("health said restarting, then running again", states.join(",").endsWith("restarting,running"), `${states.join(" -> ")} within ${Date.now() - killedAt} ms`);
  const after = (await stats()).recorder;
  check("the relay started a new recorder process", after.restarts === before.restarts + 1 && after.pid !== before.pid);
  check("the call carried on: nobody left, no track ended", (await getRoom(room)).body.tracks.length === 4 && api.of("track-ended", room).length === 0);
  await exited(game);
  await sleep(1000);
  await closeRoom(room);
  const closed = await api.waitFor("room-closed", (c) => c.room === room, 120);
  const files = await fetchRecorded(closed, dir);
  for (const id of [tracks.camera, tracks.mic, gameStarted.track.id]) {
    const { index, parts } = await liveParts(room, id);
    const media = index.pieces.filter((p) => p.pts !== null);
    const lastOfFirst = media.filter((p) => p.key.split("/").at(-2) === "1").at(-1)!;
    const firstOfSecond = media.find((p) => p.key.split("/").at(-2) === "2");
    console.log(`    live pieces of ${id.slice(0, 8)}: parts ${parts.join(",")}; part 1 ends ${new Date((lastOfFirst.pts! + lastOfFirst.duration) / 1e6).toISOString().slice(11, 23)}, part 2 starts ${firstOfSecond ? new Date(firstOfSecond.pts! / 1e6).toISOString().slice(11, 23) : "never"} (hole ${firstOfSecond ? ((firstOfSecond.pts! - lastOfFirst.pts! - lastOfFirst.duration) / 1e9).toFixed(1) : "?"} s; killed at ${new Date(killedAt).toISOString().slice(11, 23)})`);
    check(`track ${id.slice(0, 8)}: live recording resumed as part 2`, parts.includes("1") && parts.includes("2"));
  }
  const gameFile = files.find((f) => f.track.track.id === gameStarted.track.id)!;
  const video = matchingRun(frameHashes(GAME, "video"), frameHashes(gameFile.path, "video"));
  check("the packet log has no hole: every frame of the game feed, bit for bit", video.matched === 1800 && video.skipped === 0 && gameFile.info.frames === 1800 && gameFile.info.decodeErrors === 0, `${video.matched} of ${gameFile.info.frames}`);
  alice.kill();
};

// ---- the relay dies mid-night ------------------------------------------------------------------

const relayRestart = async (api: StandInApi) => {
  const room = randomUUID();
  const dir = outDir("relay-restart");
  say(`story "relay-restart": room ${room}`);
  await openRoom(room);
  const alice = await person(api, "alice", { cameraFile: CAMERA });
  await join(alice, room);
  const firstTracks = await on(alice, "publishCameraAndMic");
  const feedId = randomUUID();
  const token = await whipToken(room, "user-alice", "alice", feedId, "Switch");
  let game = whipPublish(GAME, token, { quiet: true });
  const firstGame = await api.waitFor("track-started", (c) => c.room === room && c.track.source === "game");
  const firstRun = (await health()).run;
  await sleep(15_000);
  say("killing the relay (SIGKILL to its container: the recorder and the worker go with it)");
  const killedAt = Date.now();
  docker("kill", settings.container);
  game.kill("SIGKILL");
  await sleep(4000);
  say("starting it again");
  const startedBefore = api.of("relay-started").length;
  execFileSync("bash", [`${HERE}scripts/dev.sh`, "up"], { stdio: "ignore" });
  const backAt = Date.now();
  const restarted = await api.waitFor("relay-started", (c) => c.run !== firstRun, 20);
  check("the new run tells the API it started", restarted.run > firstRun && api.of("relay-started").length === startedBefore + 1, `run ${firstRun} -> ${restarted.run}`);
  check("it has forgotten the room", (await getRoom(room)).status === 404);
  check("OBS's retry gets 404 until the room is open again", (await whipPost(token, SAMPLE_OFFER)).status === 404);
  check("the page's socket is gone and its resume is refused (unauthorized): it reports lost", (await on(alice, "state")).socketOpen === false && (await on(alice, "resume")).refused === "unauthorized");
  say("the API opens the night's room again; alice and OBS come back");
  const reopened = await openRoom(room);
  check("PUT opens the same room on the new run", reopened.status === 200 && reopened.body.run === restarted.run);
  await alice.page.reload();
  await join(alice, room);
  const secondTracks = await on(alice, "publishCameraAndMic");
  game = whipPublish(GAME, token, { loop: false, quiet: true });
  const secondGame = await api.waitFor("track-started", (c) => c.room === room && c.track.source === "game" && c.track.run === restarted.run);
  await sleep(12_000);
  game.kill("SIGINT");
  await sleep(1500);
  say("the API closes the night");
  await closeRoom(room);
  const closed = await api.waitFor("room-closed", (c) => c.room === room, 180);
  const files = await fetchRecorded(closed, dir);
  const runs = [...new Set(closed.recorded.map((r) => r.track.run))].sort();
  check("the files cover both runs of the relay", runs.length === 2 && runs[0] === firstRun && runs[1] === restarted.run, runs.join(", "));
  check("eight files: camera, microphone, game and game sound, twice over, none failed", closed.recorded.length === 8 && closed.unrecorded.length === 0 && files.every((f) => f.info.decodeErrors === 0), `${closed.recorded.length} recorded, ${closed.unrecorded.length} unrecorded`);
  const lastOfFirst = Math.max(...closed.recorded.filter((r) => r.track.run === firstRun).map((r) => r.lastFrameAtMs));
  const firstOfSecond = Math.min(...closed.recorded.filter((r) => r.track.run === restarted.run).map((r) => r.firstFrameAtMs));
  console.log(`    killed at ${new Date(killedAt).toISOString().slice(11, 23)}; the first run's files end at ${new Date(lastOfFirst).toISOString().slice(11, 23)} (${((killedAt - lastOfFirst) / 1000).toFixed(1)} s before the kill)`);
  console.log(`    back at ${new Date(backAt).toISOString().slice(11, 23)}; the second run's files start at ${new Date(firstOfSecond).toISOString().slice(11, 23)}; the gap in the night is ${((firstOfSecond - lastOfFirst) / 1000).toFixed(1)} s`);
  check("the first run's files end within 4 s before the kill (what was not yet uploaded is lost)", killedAt - lastOfFirst >= 0 && killedAt - lastOfFirst < 4000);
  const firstGameFile = files.find((f) => f.track.track.id === firstGame.track.id)!;
  const sent = frameHashes(GAME, "video");
  const video = matchingRun(sent, frameHashes(firstGameFile.path, "video"));
  check("the first run's game file is what was sent up to the kill, bit for bit", video.matched === firstGameFile.info.frames && video.skipped === 0 && video.offset === 0 && video.matched > 700, `${video.matched} of ${firstGameFile.info.frames} frames`);
  const secondGameFile = files.find((f) => f.track.track.id === secondGame.track.id)!;
  const video2 = matchingRun(sent, frameHashes(secondGameFile.path, "video"));
  // (ffmpeg was stopped mid-frame, so the very last frame may be cut short.)
  check("and the second run's from its start", video2.matched >= secondGameFile.info.frames - 1 && video2.skipped === 0 && video2.offset === 0 && video2.matched > 600, `${video2.matched} of ${secondGameFile.info.frames} frames`);
  const pieces = await bucket.list(relayKeys.packetLogPrefix(room));
  const byRun = new Map<string, number>();
  for (const p of pieces) byRun.set(p.key.split("/")[3]!, (byRun.get(p.key.split("/")[3]!) ?? 0) + 1);
  console.log(`    packet log: ${[...byRun].map(([run, n]) => `${n} pieces under ${run}`).join(", ")}`);
  check("the packet log's pieces sit under each run's own prefix", byRun.size === 2);
  const firstManifest = await bucket.json(relayKeys.manifest(room, firstTracks.camera));
  check("the killed run's manifests were never marked ended, and the files were made all the same", firstManifest.ended === false && closed.recorded.some((r) => r.track.id === firstTracks.camera) && closed.recorded.some((r) => r.track.id === secondTracks.camera));
  alice.kill();
};

// ---- the relay is stopped politely (SIGTERM) -----------------------------------------------------

const sigterm = async (api: StandInApi) => {
  const room = randomUUID();
  const dir = outDir("sigterm");
  say(`story "sigterm": room ${room}`);
  await openRoom(room);
  const alice = await person(api, "alice", { cameraFile: CAMERA });
  await join(alice, room);
  const tracks = await on(alice, "publishCameraAndMic");
  await api.waitFor("track-started", (c) => c.track.id === tracks.mic);
  await sleep(9300); // not a whole number of the log's two-second pieces
  say("docker stop (SIGTERM)");
  const stoppedAt = Date.now();
  docker("stop", "-t", "30", settings.container);
  const took = Date.now() - stoppedAt;
  const manifest = await bucket.json(relayKeys.manifest(room, tracks.mic));
  const pieces = await bucket.list(relayKeys.packetLogPrefix(room));
  let logged = 0;
  let last = 0;
  for (const piece of pieces) {
    for (const record of readRecords(await bucket.get(piece.key))) {
      if (record.port !== manifest.logPort || isRtcp(record.payload)) continue;
      logged++;
      last = Math.max(last, record.timeMicros);
    }
  }
  check("the relay exited by itself, in good time", took < 15_000 && docker("inspect", "-f", "{{.State.ExitCode}}", settings.container).trim() === "0", `${took} ms, exit code ${docker("inspect", "-f", "{{.State.ExitCode}}", settings.container).trim()}`);
  check("the manifests were written a last time: ended, with the last packet's time", manifest.ended === true && Math.abs(manifest.endedAtMicros / 1000 - stoppedAt) < 1500, `the last packet ${(stoppedAt - manifest.endedAtMicros / 1000).toFixed(0)} ms before the stop`);
  check("the packet log was flushed: every packet the manifest counts is in the bucket, up to the last", logged === manifest.packets && last === manifest.endedAtMicros, `${logged} of ${manifest.packets} packets in ${pieces.length} pieces`);
  const index = await bucket.liveIndex(room, tracks.mic);
  const lastPiece = index.pieces.at(-1)!;
  console.log(`    the microphone's live pieces end ${((manifest.endedAtMicros * 1000 - lastPiece.pts! - lastPiece.duration) / 1e9).toFixed(1)} s before its last packet (${index.pieces.length} pieces)`);
  say("the relay is started again and the API closes the night it never saw");
  execFileSync("bash", [`${HERE}scripts/dev.sh`, "up"], { stdio: "ignore" });
  await closeRoom(room);
  const closed = await api.waitFor("room-closed", (c) => c.room === room, 60);
  const files = await fetchRecorded(closed, dir);
  check("both tracks are files, to the last packet", files.length === 2 && closed.unrecorded.length === 0 && files.every((f) => f.info.decodeErrors === 0) && Math.abs(closed.recorded.find((r) => r.track.id === tracks.mic)!.lastFrameAtMs - manifest.endedAtMicros / 1000) < 100);
  alice.kill();
};

// ---- the API is down for a while ----------------------------------------------------------------

const apiDown = async (api: StandInApi) => {
  const room = randomUUID();
  say(`story "api-down": room ${room}`);
  await openRoom(room);
  const page = await person(api, "alice");
  say("the API goes down");
  await api.stop();
  const before = api.received.length;
  await on(page, "connect", signalUrl(), await pageToken(room, "user-alice", "alice"));
  const tracks = await on(page, "publishCameraAndMic");
  await sleep(1000);
  await on(page, "stop", tracks.mic);
  await sleep(9000);
  const waiting = (await stats()).callbacks;
  check("the room carried on without it, and the callbacks wait in the relay", (await getRoom(room)).body.tracks.length === 1 && waiting.pending === 3 && waiting.retries >= 6 && api.received.length === before, JSON.stringify(waiting));
  say("the API comes back");
  const backAt = Date.now();
  await api.start();
  await until("the callbacks", async () => (await stats()).callbacks.pending === 0, 40);
  const got = api.received.slice(before).map((r) => r.callback);
  const ids = got.map((c) => c.id);
  check("every callback is delivered once it returns, each fact once", ids.length === 3 && new Set(ids).size === 3 && ids.includes(`track:${tracks.camera}:started`) && ids.includes(`track:${tracks.mic}:started`) && ids.includes(`track:${tracks.mic}:ended`), `${ids.join(" ")} within ${((Date.now() - backAt) / 1000).toFixed(1)} s of its return`);
  const ended = got.find((c) => c.event === "track-ended");
  const startedMic = got.find((c) => c.event === "track-started" && c.track.id === tracks.mic);
  check("the facts carry the relay's times, not the delivery's", ended?.event === "track-ended" && startedMic?.event === "track-started" && ended.endedAtMs < backAt - 8000 && startedMic.track.startedAtMs < ended.endedAtMs);
  await closeRoom(room);
  await api.waitFor("room-closed", (c) => c.room === room, 60);
  page.kill();
};

// ---- a long file, read by seeking -----------------------------------------------------------------

const run = (program: string, args: string[]): Promise<string> => new Promise((resolve, reject) => execFile(program, args, { maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout))));

const seek = async (api: StandInApi) => {
  const room = randomUUID();
  const dir = outDir("seek");
  const minutes = Number(process.env["SEEK_MINUTES"] ?? 4);
  say(`story "seek": room ${room}; a game feed for ${minutes} minutes`);
  await openRoom(room);
  const game = whipPublish(GAME, await whipToken(room, "user-alice", "alice", randomUUID(), "Switch"), { quiet: true });
  await api.waitFor("track-started", (c) => c.room === room && c.track.source === "game");
  await sleep(minutes * 60_000);
  game.kill("SIGINT");
  await sleep(1500);
  const memoryBefore = (await stats()).pid;
  await closeRoom(room);
  const closed = await api.waitFor("room-closed", (c) => c.room === room, 300);
  say(`room-closed arrived ${((Date.now() - closed.closedAtMs) / 1000).toFixed(1)} s after the close (relay pid ${memoryBefore})`);
  const video = closed.recorded.find((r) => r.track.source === "game")!;
  const seconds = (video.lastFrameAtMs - video.firstFrameAtMs) / 1000;
  console.log(`    the game's file: ${(video.bytes / 1e6).toFixed(1)} MB, ${seconds.toFixed(1)} s`);
  const proxy = await bucketProxy(Number(process.env["RELAY_TEST_PROXY_PORT"] ?? 18791));
  const front = (await bucket.get(video.file)).subarray(0, 64 * 1024);
  const sidxAt = front.indexOf(Buffer.from("sidx"));
  check("the file has an index of its fragments (sidx) between its init boxes and its first fragment", sidxAt > 0 && sidxAt < front.indexOf(Buffer.from("moof")) && front.indexOf(Buffer.from("moov")) < sidxAt, `${front.readUInt16BE(sidxAt + 34)} fragments listed`);
  const from = Math.floor(seconds - 20);
  // Not the Sync kind: the proxy runs in this process and must be able to answer.
  await run("ffmpeg", ["-v", "error", "-y", "-ss", String(from), "-i", proxy.url(video.file), "-t", "5", "-c", "copy", `${dir}/cut.mp4`]);
  const cut = probe(`${dir}/cut.mp4`);
  check(
    `ffmpeg -ss ${from} -t 5 -c copy over HTTP fetches a small part of the file, not all of it`,
    proxy.counted.bytes < video.bytes / 8 && cut.frames >= 290 && cut.frames <= 420 && cut.decodeErrors === 0,
    `${(proxy.counted.bytes / 1e6).toFixed(1)} MB fetched of ${(video.bytes / 1e6).toFixed(1)} MB in ${proxy.counted.requests} requests; the cut has ${cut.frames} frames`,
  );
  proxy.counted.bytes = 0;
  const first = JSON.parse(await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-read_intervals", "%+#1", "-show_entries", "frame=pts_time", "-of", "json", proxy.url(video.file)]));
  check("its first frame is at timestamp 0", Number(first.frames[0].pts_time) === 0, `pts_time ${first.frames[0].pts_time}`);
  proxy.close();
};

// ---- a real OBS, driven by the companion ------------------------------------------------------------

/**
 * The companion's own Docker test (companion/docker), pointed at the relay:
 * a real OBS on a virtual screen goes live for 30 seconds with the WHIP
 * address and stream key the contract gives. Needs the image
 * `sc-companion-obs` (companion/docker/run.sh builds it) and the companion's
 * release binaries in COMPANION_BIN (default: companion/target/release).
 */
const obs = async (api: StandInApi) => {
  const room = randomUUID();
  const dir = outDir("obs");
  const bin = process.env["COMPANION_BIN"] ?? `${HERE}../../companion/target/release`;
  if (!existsSync(`${bin}/companion-cli`) || !existsSync(`${bin}/examples/fake_site`)) throw new Error(`no companion binaries in ${bin}: build them (cargo build --release -p smashclips-companion-core --bin companion-cli --example fake_site) or set COMPANION_BIN`);
  say(`story "obs": room ${room}`);
  await openRoom(room);
  const bob = await person(api, "bob");
  await join(bob, room);
  const feedId = randomUUID();
  const staged = `${dir}/bin`;
  mkdirSync(staged);
  execFileSync("cp", [`${bin}/companion-cli`, `${bin}/examples/fake_site`, staged]);
  execFileSync("chmod", ["-R", "a+rX", dir]);
  const container = spawn(
    "docker",
    ["--context", "default", "run", "--rm", "--name", `${settings.container}-obs`, "--network", "host", "-v", `${staged}:/companion:ro`, "-e", `WHIP_URL=${whipUrl()}`, "-e", `WHIP_KEY=${await whipToken(room, "user-alice", "alice", feedId, "Test Game")}`, process.env["SC_COMPANION_IMAGE"] ?? "sc-companion-obs"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  container.stdout.on("data", (chunk) => (output += chunk));
  container.stderr.on("data", (chunk) => (output += chunk));
  process.on("exit", () => void spawn("docker", ["--context", "default", "rm", "-f", `${settings.container}-obs`], { stdio: "ignore" }));
  const started = await api.waitFor("track-started", (c) => c.room === room && c.track.source === "game", 120);
  const sound = await api.waitFor("track-started", (c) => c.room === room && c.track.source === "game-audio", 10);
  console.log(`    OBS's picture: ${JSON.stringify(started.track.codec)}; its sound: ${JSON.stringify(sound.track.codec)}`);
  check("OBS's feed is in the room as the token says: game and game-audio from obs, labelled Test Game", started.track.origin === "obs" && started.track.label === "Test Game" && sound.track.label === "Test Game audio" && started.track.peerId === `feed:user-alice:${feedId}`);
  // Whether a browser can watch it is the browser's business (it must list the profile OBS declares).
  const view = (await on(bob, "state")).peers.flatMap((p: any) => p.tracks).find((t: any) => t.id === started.track.id);
  let watched = "";
  try {
    await on(bob, "watch", view);
    await sleep(8000);
    const got = ((await on(bob, "received")) as any[]).find((r) => r.id === started.track.id);
    watched = `decoded ${got?.frames ?? 0} frames at ${got?.width}x${got?.height}`;
    check("this machine's Chromium watches OBS's picture", (got?.frames ?? 0) > 100, watched);
  } catch (error) {
    watched = String(error);
    check("this machine's Chromium watches OBS's picture", false, watched.slice(0, 200));
  }
  const code = await exited(container);
  const verdict = output.slice(output.lastIndexOf("=== verdict"));
  // What the companion said of the picture, and whether OBS could draw the window itself.
  console.log(output.split("\n").filter((l) => /^picture: |^window capture refused/.test(l)).map((l) => `    ${l}`).join("\n"));
  console.log(verdict.split("\n").map((l) => `    ${l}`).join("\n"));
  check("every one of the companion's own checks passed", code === 0 && !/^FAIL/m.test(verdict), `exit ${code}`);
  check("OBS stopping ended the feed's tracks (stopped)", (await api.waitFor("track-ended", (c) => c.trackId === started.track.id, 20)).reason === "stopped");
  await closeRoom(room);
  const closed = await api.waitFor("room-closed", (c) => c.room === room, 120);
  const files = await fetchRecorded(closed, dir);
  const picture = files.find((f) => f.track.track.id === started.track.id);
  const keyframes = picture ? execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-skip_frame", "nokey", "-show_entries", "frame=pts_time", "-of", "csv=p=0", picture.path]).toString().trim().split("\n").map(Number) : [];
  const spacing = keyframes.slice(1).map((t, i) => t - keyframes[i]!);
  check("OBS's picture and sound are files without a decode error", files.length === 2 && files.every((f) => f.info.decodeErrors === 0 && f.info.frames > 500), files.map((f) => `${f.info.codec} ${f.info.frames} frames`).join(", "));
  console.log(`    ${picture?.info.width}x${picture?.info.height}; ${keyframes.length} keyframes, ${Math.min(...spacing).toFixed(3)} to ${Math.max(...spacing).toFixed(3)} s apart`);
  // The right size, rate and keyframes say nothing about what is in the picture: D45's was black throughout.
  const seen = picture ? pictureOf(picture.path) : { samples: 0, lit: 0, changed: 0, brightest: 0 };
  check("the recorded picture is not black: nine in ten of its seconds show something", seen.samples > 10 && seen.lit >= seen.samples * 0.9, `${seen.lit} of ${seen.samples} sampled frames lit, brightest level ${seen.brightest}`);
  check("and it moves: nine in ten of its seconds differ from the one before", seen.changed >= (seen.samples - 1) * 0.9, `${seen.changed} of ${seen.samples - 1} changes`);
  bob.kill();
};


// ---- packets that never came ------------------------------------------------------------------

/**
 * Sound and picture after lost packets that were never resent. The sync
 * pattern goes out on one WHIP feed for 30 s; its room's packet log is then
 * copied to a second room with packets taken out (sound: one at 5.5 s, two at
 * 12.5 s, three at 20.5 s, all in the silence between beeps; picture: one
 * from the middle of a frame at 8.5 s and one from the keyframe at 16 s), and
 * that room is closed, which makes its files from the copy. Before D46 every
 * beep in the two seconds after a loss came early by what was lost.
 */
const loss = async (api: StandInApi) => {
  const room = randomUUID();
  const dir = outDir("loss");
  say(`story "loss": room ${room}`);
  await openRoom(room);
  const feedId = randomUUID();
  const peerId = `feed:user-alice:${feedId}`;
  const token = await whipToken(room, "user-alice", "alice", feedId, "Sync");
  // syncSource sends the same pattern on two connections; the second is a feed of its own.
  const source = syncSource(token, await whipToken(room, "user-alice", "alice", randomUUID(), "Sync 2"), 30);
  await api.waitFor("track-started", (c) => c.track.peerId === peerId && c.track.source === "game", 30);
  await exited(source);
  await sleep(3000);
  await closeRoom(room);
  const closed = await api.waitFor("room-closed", (c) => c.room === room, 120);
  const picture = closed.recorded.find((r) => r.track.peerId === peerId && r.track.source === "game")!;
  const sound = closed.recorded.find((r) => r.track.peerId === peerId && r.track.source === "game-audio")!;

  // The copy, with the losses.
  const copy = randomUUID();
  const manifests = new Map<number, { audio: boolean; ssrc?: number }>();
  for (const { key } of await bucket.list(relayKeys.manifestPrefix(room))) {
    const manifest = await bucket.json(key);
    if (manifest.track.id === picture.track.id || manifest.track.id === sound.track.id) manifests.set(manifest.logPort, { audio: manifest.track.id === sound.track.id, ssrc: manifest.logged.ssrc });
    await bucket.put(key.replace(room, copy), JSON.stringify(manifest).replaceAll(room, copy));
  }
  const pieces = (await bucket.list(relayKeys.packetLogPrefix(room))).map((o) => o.key).sort();
  const records = new Map<string, ReturnType<typeof readRecords>>();
  for (const key of pieces) records.set(key, readRecords(await bucket.get(key)));
  const ours = (r: { port: number; payload: Buffer }) => {
    const track = manifests.get(r.port);
    return track && !isRtcp(r.payload) && (track.ssrc === undefined || r.payload.readUInt32BE(8) === track.ssrc) ? track : undefined;
  };
  const all = [...records.values()].flat();
  const first = (audio: boolean) => all.find((r) => ours(r)?.audio === audio)!.payload.readUInt32BE(4);
  const [soundZero, pictureZero] = [first(true), first(false)];
  const seconds = (r: { payload: Buffer }, audio: boolean) => ((r.payload.readUInt32BE(4) - (audio ? soundZero : pictureZero) + 2 ** 32) % 2 ** 32) / (audio ? 48_000 : 90_000);
  const dropped = new Set<Buffer>();
  // Sound: whole 20 ms packets, away from the beeps.
  for (const [at, count] of [[5.5, 1], [12.5, 2], [20.5, 3]] as const) {
    for (const r of all.filter((r) => ours(r)?.audio === true && seconds(r, true) >= at && seconds(r, true) < at + count * 0.02 - 0.001)) dropped.add(r.payload);
  }
  // Picture: the middle packet of the frame nearest each time.
  for (const at of [8.5, 16]) {
    const frames = all.filter((r) => ours(r)?.audio === false);
    const nearest = frames.reduce((best, r) => (Math.abs(seconds(r, false) - at) < Math.abs(seconds(best, false) - at) ? r : best));
    const frame = frames.filter((r) => r.payload.readUInt32BE(4) === nearest.payload.readUInt32BE(4));
    dropped.add(frame[Math.floor(frame.length / 2)]!.payload);
    console.log(`    the picture's frame at ${seconds(nearest, false).toFixed(3)} s is ${frame.length} packets; one taken out`);
  }
  for (const [key, list] of records) {
    const kept = list.filter((r) => !dropped.has(r.payload));
    const body = Buffer.alloc(24 + kept.reduce((n, r) => n + RECORD_OVERHEAD + r.payload.length, 0));
    fileHeader().copy(body, 0);
    let at = 24;
    for (const r of kept) at = writeRecord(body, at, r.timeMicros, r.port, r.payload);
    await bucket.put(key.replace(room, copy), body);
  }
  console.log(`    copied to room ${copy} without ${dropped.size} packets`);
  check("closing the copy makes its files from the bucket", (await closeRoom(copy)).status === 202);
  const remade = await api.waitFor("room-closed", (c) => c.room === copy, 120);
  const files = await fetchRecorded(remade, dir);
  const video = files.find((f) => f.track.track.id === picture.track.id)!;
  const audio = files.find((f) => f.track.track.id === sound.track.id)!;
  check("both files decode without an error", video.info.decodeErrors === 0 && audio.info.decodeErrors === 0, `picture ${video.info.decodeErrors}, sound ${audio.info.decodeErrors}`);
  const flashes = syncEvents(video.path, video.track.firstFrameAtMs / 1000);
  // As a player hears it: samples end to end (ffmpeg's timestamps keep the gap a lost packet leaves, and a player does not).
  const beeps = playedBeeps(audio.path, audio.track.firstFrameAtMs / 1000);
  const pairs = beepAgainstFlash(flashes, beeps).slice(1, -1);
  const t0 = Math.min(...flashes);
  console.log(`    sound against picture, each second (ms): ${pairs.map((p) => `${(p.at - t0).toFixed(0)}:${p.ms.toFixed(0)}`).join(" ")}`);
  const spread = Math.max(...pairs.map((p) => p.ms)) - Math.min(...pairs.map((p) => p.ms));
  check("sound keeps its place against the picture from start to end, losses and all: within 10 ms at every flash", pairs.length >= 25 && spread <= 10, `${pairs.length} flashes, spread ${spread.toFixed(1)} ms`);
  const length = (f: typeof video) => (f.track.lastFrameAtMs - f.track.firstFrameAtMs) / 1000;
  check("each file is as long as the original's", Math.abs(length(video) - (picture.lastFrameAtMs - picture.firstFrameAtMs) / 1000) < 0.05 && Math.abs(length(audio) - (sound.lastFrameAtMs - sound.firstFrameAtMs) / 1000) < 0.05 && Math.abs(audio.info.duration - (sound.lastFrameAtMs - sound.firstFrameAtMs) / 1000) < 0.05, `picture ${length(video)} s, sound ${length(audio)} s, ffprobe ${audio.info.duration} s`);
};

const stories: Record<string, (api: StandInApi) => Promise<void>> = { loss, night, reload, replace, feed, pause, "recorder-kill": recorderKill, "relay-restart": relayRestart, sigterm, "api-down": apiDown, seek, obs };
// `seek` takes minutes and `obs` needs the companion's image; both are asked for by name.
const wanted = process.argv[2] === "all" ? Object.keys(stories).filter((name) => name !== "seek" && name !== "obs") : process.argv.slice(2);
if (wanted.length === 0 || wanted.some((name) => !stories[name])) {
  console.error(`usage: node scripts/stories.ts ${Object.keys(stories).join(" | ")} | all`);
  process.exit(2);
}
const api = new StandInApi();
await api.start();
say(`stand-in API on ${api.url}; relay ${settings.relayUrl}: ${JSON.stringify(await health())}`);
for (const name of wanted) {
  await stories[name]!(api);
  console.log();
}
cleanUp();
await api.stop();
console.log(failures === 0 ? "every check passed" : `${failures} check(s) FAILED`);
process.exit(failures);
