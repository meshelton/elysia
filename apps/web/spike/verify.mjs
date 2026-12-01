// Verifies a recording spike run: downloads the room's files from the bucket
// and checks them against the webhooks the API recorded.
//
//   source infra/scripts/spike-env.sh
//   node apps/web/spike/verify.mjs --room night1 --dir /some/empty/dir [--drive drive.json]
//
// For each track it reports the file, container, codec and duration, and for
// video from a "clock" participant how far the start time LiveKit reported
// is from the time actually recorded in the picture.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CELLS, epochOf, readTick } from "../src/spike/stamp.ts";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const room = option("room");
const dir = option("dir");
const drive = option("drive") ? JSON.parse(readFileSync(option("drive"), "utf8")) : undefined;
if (!room || !dir) throw new Error("--room and --dir are required");
const { SPIKE_KEY, API_URL, RECORDINGS_BUCKET, RECORDINGS_ENDPOINT } = process.env;
if (!SPIKE_KEY || !RECORDINGS_BUCKET) throw new Error("source infra/scripts/spike-env.sh first");

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const nsToMs = (ns) => Number(BigInt(ns || "0") / 1_000_000n);

// 1. Webhooks: who published what, and what Egress says it recorded.
const { events } = await (await fetch(`${API_URL}/webhooks`, { headers: { "x-spike-key": SPIKE_KEY } })).json();
const mine = events.filter((e) => e.room === room);
const tracks = new Map();
for (const event of mine) {
  if (event.event === "track_published") {
    tracks.set(event.track.sid, {
      sid: event.track.sid,
      participant: event.participant,
      source: event.track.source,
      mimeType: event.track.mimeType,
      publishedAt: event.createdAt,
    });
  }
}
for (const event of mine) {
  const track = event.egress?.trackId && tracks.get(event.egress.trackId);
  if (!track) continue;
  if (event.event === "egress_started") track.egressStartedEvent = true;
  if (event.event === "egress_ended") {
    track.egressId = event.egress.egressId;
    track.status = event.egress.status;
    track.error = event.egress.error;
    track.egressStartedAtMs = nsToMs(event.egress.startedAt);
    track.egressEndedAtMs = nsToMs(event.egress.endedAt);
    const file = event.egress.files[0];
    if (file) {
      track.filename = file.filename;
      track.fileStartedAtMs = nsToMs(file.startedAt);
      track.fileEndedAtMs = nsToMs(file.endedAt);
      track.reportedSize = Number(file.size);
    }
  }
}

// 2. The files themselves.
mkdirSync(dir, { recursive: true });
const remote = `:s3,provider=DigitalOcean,env_auth=true,endpoint=${RECORDINGS_ENDPOINT.replace("https://", "")}:${RECORDINGS_BUCKET}/raw/${room}`;
execFileSync("rclone", ["copy", remote, dir], { stdio: ["ignore", "inherit", "inherit"] });
const listing = execFileSync("rclone", ["lsf", "-R", "--files-only", "--format", "sp", remote], { encoding: "utf8" });
const inBucket = new Map(listing.trim().split("\n").filter(Boolean).map((line) => {
  const [size, path] = line.split(";");
  return [`raw/${room}/${path}`, Number(size)];
}));

const probe = (file) =>
  JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", file], { encoding: "utf8" }),
  );

/** Clock times read from the strip at the top of every 15th frame: [{ pts, epochMs }]. */
const stampsIn = (file, width, nearMs) => {
  const result = spawnSync(
    "ffmpeg",
    ["-v", "info", "-i", file,
     "-vf", `select='not(mod(n\\,15))',crop=iw:ih*0.03:0:ih*0.05,scale=${width}:1:flags=area,format=gray,showinfo`,
     "-fps_mode", "passthrough", "-f", "rawvideo", "-"],
    { maxBuffer: 256 * 1024 * 1024 },
  );
  const times = [...String(result.stderr).matchAll(/pts_time:([0-9.]+)/g)].map((m) => Number(m[1]));
  const rows = result.stdout;
  const stamps = [];
  for (let i = 0; i < times.length && (i + 1) * width <= rows.length; i++) {
    const tick = readTick(rows.subarray(i * width, (i + 1) * width));
    if (tick !== undefined) stamps.push({ pts: times[i], epochMs: epochOf(tick, nearMs) });
  }
  return stamps;
};

const report = [];
for (const track of tracks.values()) {
  const row = { ...track };
  report.push(row);
  if (!track.filename) continue;
  const local = join(dir, track.filename.replace(`raw/${room}/`, ""));
  row.bucketSize = inBucket.get(track.filename);
  const info = probe(local);
  const stream = info.streams[0];
  row.container = info.format.format_name;
  row.codec = stream.codec_name;
  row.durationS = Number(info.format.duration);
  if (stream.codec_type === "video") {
    row.size = `${stream.width}x${stream.height}`;
    row.fps = stream.avg_frame_rate;
  } else {
    row.channels = stream.channels;
    row.sampleRate = Number(stream.sample_rate);
  }
  row.reportedDurationS = (track.fileEndedAtMs - track.fileStartedAtMs) / 1000;

  // How far is the reported start from the truth? Only clock sources carry the truth.
  const fromDrive = drive?.participants.find((p) => p.identity === track.participant);
  const clocked = fromDrive ? fromDrive.source === "clock" || track.source === "SCREEN_SHARE" : false;
  if (clocked && stream.codec_type === "video") {
    const stamps = stampsIn(local, CELLS * 16, track.fileStartedAtMs);
    // For a frame shown at file time `pts`, the picture says it was drawn at
    // `epochMs`. If the reported start were exact and the path instant, then
    // fileStartedAt + pts == epochMs. The difference is delay plus error.
    const lags = stamps.map((s) => track.fileStartedAtMs + s.pts * 1000 - s.epochMs);
    row.stampedFrames = stamps.length;
    if (lags.length > 0) {
      row.lagMs = { median: Math.round(median(lags)), min: Math.round(Math.min(...lags)), max: Math.round(Math.max(...lags)) };
    }
  }
  // Audio start times are not checked against the clock here: the "clock"
  // microphone's beeps turned out not to be evenly spaced at the source, so
  // they cannot serve as a reference. See docs/spikes/recording.md.
}

const counts = {};
for (const event of mine) counts[event.event] = (counts[event.event] ?? 0) + 1;
const result = { room, bucket: RECORDINGS_BUCKET, webhooks: counts, filesInBucket: inBucket.size, tracks: report };
writeFileSync(join(dir, "verify.json"), JSON.stringify(result, null, 2));

console.log(`room ${room}: ${report.length} tracks published, ${inBucket.size} files in the bucket`);
console.log("webhooks:", JSON.stringify(counts));
for (const r of report) {
  console.log(
    [
      r.participant.padEnd(6),
      r.source.padEnd(12),
      r.mimeType.padEnd(11),
      (r.status ?? "NO egress_ended").padEnd(15),
      `${r.container ?? "-"}/${r.codec ?? "-"}`.padEnd(30),
      r.size ?? (r.channels ? `${r.channels}ch ${r.sampleRate}Hz` : ""),
      `file ${r.durationS?.toFixed(2)}s reported ${r.reportedDurationS?.toFixed(2)}s`,
      r.bucketSize === r.reportedSize ? `size ok (${r.bucketSize})` : `SIZE MISMATCH bucket ${r.bucketSize} reported ${r.reportedSize}`,
      r.lagMs ? `lag median ${r.lagMs.median}ms [${r.lagMs.min}..${r.lagMs.max}] over ${r.stampedFrames} frames` : "",
    ].join("  "),
  );
}
