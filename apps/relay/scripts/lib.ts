// What the test scripts share: a stand-in for the site's API (it opens rooms,
// signs tokens, and receives and checks the relay's callbacks), people in
// headless Chromium on the test page, ffmpeg publishing over WHIP, and a look
// into the bucket. Everything goes through the contract
// (packages/core/src/relay.ts); nothing here reaches into the relay.
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import * as Schema from "effect/Schema";
import {
  ALL_RELAY_SOURCES,
  joinLiveIndexes,
  RELAY_CALLBACK_PATH,
  RELAY_COMMAND_PATHS,
  RELAY_SIGNATURE_HEADER,
  RelayCallback,
  relayKeys,
  type RelayLiveIndex,
  relaySignalUrl,
  type RelaySource,
  relayWhipUrl,
  signRelayRequest,
  signRelayToken,
  verifyRelayRequest,
} from "@smash-clips/core";
import { type BrowserServer, chromium, type Page } from "playwright-core";
import { getObject, getObjectResponse, listObjects, putObject, type S3Config } from "../src/s3.ts";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const clock = () => new Date().toISOString().slice(11, 23);
export const say = (text: string) => console.log(`${clock()}  ${text}`);

/** Where everything is, from the same variables `scripts/dev.sh` takes. */
export const settings = {
  relayUrl: `http://127.0.0.1:${process.env["RELAY_HTTP_PORT"] ?? 8787}`,
  secret: process.env["RELAY_SECRET"] ?? "development-relay-secret-0123456789abcdef",
  apiPort: Number(new URL(process.env["RELAY_API_URL"] ?? "http://127.0.0.1:3000").port || 80),
  container: process.env["RELAY_DEV_NAME"] ?? "sc-relay-dev",
  s3: {
    endpoint: process.env["RELAY_S3_ENDPOINT"] ?? `http://127.0.0.1:${process.env["RELAY_MINIO_PORT"] ?? 9100}`,
    region: process.env["RELAY_S3_REGION"] ?? "us-east-1",
    bucket: process.env["RELAY_S3_BUCKET"] ?? "relay",
    accessKey: process.env["RELAY_S3_ACCESS_KEY"] ?? "relaydev",
    secretKey: process.env["RELAY_S3_SECRET_KEY"] ?? "relaydev-secret",
  } satisfies S3Config,
};

const decodeCallback = Schema.decodeUnknownOption(RelayCallback);

export type Received = { at: number; callback: RelayCallback };

/**
 * The stand-in API: receives the relay's callbacks, refuses any whose
 * signature is not good, and serves the test page. `stop` makes it
 * unreachable, as an API that is down would be.
 */
export class StandInApi {
  private server: Server | undefined;
  /** Every callback that arrived with a good signature, in order, duplicates included. */
  received: Received[] = [];
  badSignatures = 0;
  undecodable = 0;
  readonly port: number;

  constructor(port: number = settings.apiPort) {
    this.port = port;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  start(): Promise<void> {
    const page = (name: string) => readFileSync(new URL(`../test-page/${name}`, import.meta.url));
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const body = Buffer.concat(chunks).toString("utf8");
        if (request.method === "GET" && request.url === "/") return response.writeHead(200, { "content-type": "text/html" }).end(page("index.html"));
        if (request.method === "GET" && request.url === "/client.bundle.js") return response.writeHead(200, { "content-type": "text/javascript" }).end(page("client.bundle.js"));
        if (request.method === "POST" && request.url === RELAY_CALLBACK_PATH) {
          const header = request.headers[RELAY_SIGNATURE_HEADER];
          const good = await verifyRelayRequest(settings.secret, { direction: "callback", method: "POST", path: RELAY_CALLBACK_PATH, body }, Array.isArray(header) ? header[0] : header, Date.now());
          if (!good) {
            this.badSignatures++;
            return response.writeHead(401).end();
          }
          let decoded: ReturnType<typeof decodeCallback>;
          try {
            decoded = decodeCallback(JSON.parse(body));
          } catch {
            decoded = decodeCallback(undefined);
          }
          if (decoded._tag === "None") {
            this.undecodable++;
            return response.writeHead(422).end();
          }
          this.received.push({ at: Date.now(), callback: decoded.value });
          return response.writeHead(204).end();
        }
        response.writeHead(404).end();
      })();
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, "127.0.0.1", () => resolve());
    });
  }

  async stop() {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  of<E extends RelayCallback["event"]>(event: E, room?: string): Extract<RelayCallback, { event: E }>[] {
    return this.received
      .map((r) => r.callback)
      .filter((c): c is Extract<RelayCallback, { event: E }> => c.event === event && (room === undefined || !("room" in c) || c.room === room));
  }

  /** Waits for a callback, and fails loudly when it does not come. */
  async waitFor<E extends RelayCallback["event"]>(event: E, match: (callback: Extract<RelayCallback, { event: E }>) => boolean = () => true, seconds = 30): Promise<Extract<RelayCallback, { event: E }>> {
    const until = Date.now() + seconds * 1000;
    for (;;) {
      const found = this.of(event).find(match);
      if (found) return found;
      if (Date.now() > until) throw new Error(`no ${event} callback within ${seconds} s`);
      await sleep(100);
    }
  }

  /** One line per callback, for the scripts' output. */
  summary(room?: string): string[] {
    return this.received
      .filter((r) => room === undefined || !("room" in r.callback) || r.callback.room === room)
      .map(({ at, callback: c }) => {
        const time = new Date(at).toISOString().slice(11, 23);
        if (c.event === "track-started") return `${time}  track-started  ${c.id}  ${c.track.peerId} ${c.track.source}/${c.track.origin} "${c.track.label}" ${c.track.codec.mimeType} layers=${c.track.simulcastLayers}`;
        if (c.event === "track-ended") return `${time}  track-ended    ${c.id}  ${c.reason}`;
        if (c.event === "room-emptied") return `${time}  room-emptied   ${c.id}`;
        if (c.event === "room-closed") return `${time}  room-closed    ${c.id}  recorded=${c.recorded.length} unrecorded=${c.unrecorded.length}`;
        return `${time}  relay-started  ${c.id}`;
      });
  }
}

/** A signed command to the relay, as the API sends them. */
export const command = async (method: string, path: string, options: { secret?: string; sign?: boolean } = {}): Promise<{ status: number; body: any }> => {
  const headers: Record<string, string> = {};
  if (options.sign !== false) headers[RELAY_SIGNATURE_HEADER] = await signRelayRequest(options.secret ?? settings.secret, { direction: "command", method, path, body: "" }, Date.now());
  const response = await fetch(`${settings.relayUrl}${path}`, { method, headers });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: left as text.
  }
  return { status: response.status, body };
};

export const openRoom = (room: string) => command("PUT", RELAY_COMMAND_PATHS.room(room));
export const getRoom = (room: string) => command("GET", RELAY_COMMAND_PATHS.room(room));
export const closeRoom = (room: string) => command("POST", RELAY_COMMAND_PATHS.closeRoom(room));
export const removePeer = (room: string, peerId: string) => command("DELETE", RELAY_COMMAND_PATHS.peer(room, peerId));
export const health = async () => (await fetch(`${settings.relayUrl}${RELAY_COMMAND_PATHS.health}`)).json();
export const stats = async () => (await command("GET", "/v1/debug/stats")).body;

export const pageToken = (room: string, userId: string, name: string, options: { publish?: readonly RelaySource[]; watch?: boolean; lifeSeconds?: number; secret?: string } = {}) =>
  signRelayToken(options.secret ?? settings.secret, { kind: "page", room, userId, name, publish: options.publish ?? ALL_RELAY_SOURCES, watch: options.watch ?? true }, Date.now(), options.lifeSeconds);

export const whipToken = (room: string, userId: string, name: string, feedId: string, label: string) =>
  signRelayToken(settings.secret, { kind: "whip", room, userId, name, feedId, label }, Date.now());

export const signalUrl = () => relaySignalUrl(settings.relayUrl);
export const whipUrl = () => relayWhipUrl(settings.relayUrl);

// ---- people -----------------------------------------------------------------------

export type Person = { name: string; userId: string; page: Page; server: BrowserServer; kill: () => void };

const everything: { kill: () => void }[] = [];
/** Whatever happens, leave no browser or ffmpeg behind. */
export const cleanUp = () => {
  for (const thing of everything.splice(0)) {
    try {
      thing.kill();
    } catch {
      // Already gone.
    }
  }
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => (cleanUp(), process.exit(1)));
process.on("uncaughtException", (error) => (console.error(error), cleanUp(), process.exit(1)));
process.on("unhandledRejection", (error) => (console.error(error), cleanUp(), process.exit(1)));

/** A person: a headless Chromium of their own (so one can be killed outright) on the test page, with a fake camera and microphone. */
export const person = async (api: StandInApi, name: string, options: { cameraFile?: string; microphoneFile?: string } = {}): Promise<Person> => {
  const server = await chromium.launchServer({
    executablePath: process.env["CHROMIUM"] ?? "/usr/bin/chromium",
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      ...(options.cameraFile ? [`--use-file-for-fake-video-capture=${options.cameraFile}`] : []),
      ...(options.microphoneFile ? [`--use-file-for-fake-audio-capture=${options.microphoneFile}`] : []),
    ],
  });
  const kill = () => server.process().kill("SIGKILL");
  everything.push({ kill });
  const browser = await chromium.connect(server.wsEndpoint());
  const page = await browser.newPage();
  page.on("pageerror", (error) => console.log(`${name}: page error: ${error.message}`));
  await page.goto(api.url);
  return { name, userId: `user-${name}`, page, server, kill };
};

/** The person asks the stand-in API for a token and joins. */
export const join = async (who: Person, room: string, options: Parameters<typeof pageToken>[3] = {}) => {
  const token = await pageToken(room, who.userId, who.name, options);
  return who.page.evaluate(([url, t]) => (window as any).relay.connect(url, t), [signalUrl(), token] as const);
};

/** Calls a method of the test page's `window.relay`. */
export const on = <T = any>(who: Person, method: string, ...args: unknown[]): Promise<T> =>
  who.page.evaluate(([m, a]) => (window as any).relay[m as string](...(a as unknown[])), [method, args] as const);

// ---- OBS's stand-in: ffmpeg over WHIP ----------------------------------------------------

/** Publishes a file over WHIP without re-encoding, in real time, as OBS would a game. */
export const whipPublish = (file: string, token: string, options: { loop?: boolean; quiet?: boolean } = {}): ChildProcess => {
  const child = spawn(
    "ffmpeg",
    ["-v", "error", "-re", "-readrate_initial_burst", "0.01", ...(options.loop === false ? [] : ["-stream_loop", "-1"]), "-i", file, "-c", "copy", "-f", "whip", "-authorization", token, whipUrl()],
    { stdio: ["ignore", "ignore", options.quiet ? "ignore" : "inherit"] },
  );
  everything.push({ kill: () => child.kill("SIGKILL") });
  return child;
};

/** Resolves with a child's exit code, also when it has exited already. */
export const exited = (child: ChildProcess): Promise<number | null> =>
  child.exitCode !== null || child.signalCode !== null ? Promise.resolve(child.exitCode) : new Promise((resolve) => child.on("exit", (code) => resolve(code)));

/** One WHIP POST by hand, for the status codes: answers the status and the Location. */
export const whipPost = async (token: string | undefined, sdp: string) => {
  const response = await fetch(whipUrl(), { method: "POST", headers: { "content-type": "application/sdp", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: sdp });
  await response.text();
  return { status: response.status, location: response.headers.get("location") };
};

/** An SDP offer good enough to be answered (H.264 and Opus), for requests that are refused before media matters. */
export const SAMPLE_OFFER = [
  "v=0",
  "o=- 1 1 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0 1",
  "a=ice-ufrag:abcd",
  "a=ice-pwd:abcdefghijklmnopqrstuvwx",
  "a=fingerprint:sha-256 " + Array.from({ length: 32 }, (_, i) => (i + 16).toString(16).toUpperCase()).join(":"),
  "a=setup:actpass",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 0.0.0.0",
  "a=mid:0",
  "a=sendonly",
  "a=rtcp-mux",
  "a=rtpmap:111 opus/48000/2",
  "a=ssrc:1111 cname:test",
  "m=video 9 UDP/TLS/RTP/SAVPF 96",
  "c=IN IP4 0.0.0.0",
  "a=mid:1",
  "a=sendonly",
  "a=rtcp-mux",
  "a=rtpmap:96 H264/90000",
  "a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
  "a=ssrc:2222 cname:test",
  "",
].join("\r\n");

// ---- the bucket ----------------------------------------------------------------------

export const bucket = {
  list: (prefix: string) => listObjects(settings.s3, prefix),
  get: (key: string) => getObject(settings.s3, key),
  put: (key: string, body: Uint8Array | string) => putObject(settings.s3, key, body),
  json: async (key: string) => JSON.parse((await getObject(settings.s3, key)).toString("utf8")),
  /** A track's whole index of live pieces: every file under its index prefix, as one list (and how many files that was). */
  liveIndex: async (room: string, trackId: string): Promise<{ pieces: RelayLiveIndex["pieces"]; files: number }> => {
    const files = await listObjects(settings.s3, relayKeys.liveIndexPrefix(room, trackId));
    const indexes = await Promise.all(files.map(async ({ key }) => JSON.parse((await getObject(settings.s3, key)).toString("utf8")) as RelayLiveIndex));
    return { pieces: joinLiveIndexes(indexes), files: files.length };
  },
};

/**
 * The bucket over plain HTTP on a local port, as a presigned link would give
 * it, counting the bytes it hands out: to see how much of a file a reader
 * that seeks really fetches.
 */
export const bucketProxy = async (port: number) => {
  const counted = { bytes: 0, requests: 0 };
  const server = createServer((request, response) => {
    void (async () => {
      const upstream = await getObjectResponse(settings.s3, decodeURIComponent((request.url ?? "/").slice(1)), request.headers.range);
      const headers: Record<string, string> = {};
      for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "etag"]) if (upstream.headers.get(name)) headers[name] = upstream.headers.get(name)!;
      response.writeHead(upstream.status, headers);
      counted.requests++;
      if (request.method === "HEAD" || !upstream.body) return response.end();
      const reader = upstream.body.getReader();
      // The reader may hang up early (that is the point); stop fetching when it does.
      request.socket.on("close", () => void reader.cancel().catch(() => {}));
      for (;;) {
        const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (done || !value) break;
        counted.bytes += value.length;
        if (!response.write(value)) await new Promise((resolve) => response.once("drain", resolve));
      }
      response.end();
    })().catch(() => response.destroy());
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { url: (key: string) => `http://127.0.0.1:${port}/${key}`, counted, close: () => (server.closeAllConnections(), server.close()) };
};

/** What ffprobe sees in a file, and how many errors ffmpeg reports decoding all of it. */
export const probe = (file: string): { codec: string; frames: number; width?: number; height?: number; start: number; duration: number; decodeErrors: number } => {
  const out = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-count_frames", "-show_entries", "format=start_time,duration:stream=codec_name,nb_read_frames,width,height", "-of", "json", file]).toString());
  const stream = out.streams[0] ?? {};
  let errors = "";
  try {
    // -fps_mode passthrough: keep every frame's own timestamp (cameras are not at a fixed rate).
    execFileSync("ffmpeg", ["-v", "error", "-i", file, "-fps_mode", "passthrough", "-f", "null", "-"], { stdio: ["ignore", "ignore", "pipe"] });
  } catch (error) {
    errors = String((error as { stderr?: Buffer }).stderr ?? error);
  }
  return {
    codec: stream.codec_name,
    frames: Number(stream.nb_read_frames ?? 0),
    ...(stream.width ? { width: stream.width, height: stream.height } : {}),
    start: Number(out.format.start_time),
    duration: Number(out.format.duration),
    decodeErrors: errors.split("\n").filter((line) => /^\[(h264|opus|mov)/.test(line)).length,
  };
};

/**
 * What a recorded picture shows, from one small grey frame a second: how
 * many of those frames are not black (their brightest tenth is above video
 * black) and how many differ from the one before. A feed that was black, or
 * a frozen one, shows here whatever its size, rate and keyframes say.
 */
export const pictureOf = (file: string): { samples: number; lit: number; changed: number; brightest: number } => {
  const [width, height] = [64, 36];
  const raw = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-vf", `fps=1,scale=${width}:${height},format=gray`, "-f", "rawvideo", "-"], { maxBuffer: 256 * 1024 * 1024 });
  const frames: Buffer[] = [];
  for (let at = 0; at + width * height <= raw.length; at += width * height) frames.push(raw.subarray(at, at + width * height));
  let [lit, changed, brightest] = [0, 0, 0];
  frames.forEach((frame, i) => {
    const sorted = [...frame].sort((a, b) => a - b);
    const bright = sorted[Math.floor(sorted.length * 0.9)]!;
    brightest = Math.max(brightest, sorted.at(-1)!);
    if (bright > 32) lit += 1;
    const before = frames[i - 1];
    if (before && frame.reduce((sum, value, at) => sum + Math.abs(value - before[at]!), 0) / frame.length > 1) changed += 1;
  });
  return { samples: frames.length, lit, changed, brightest };
};

/**
 * The sync pattern's events in a file (`syncSource` in stories.ts), on the
 * file's own timeline plus `offset` seconds: when each flash starts in a
 * picture, when each beep starts in a sound. As scripts/sync-times.py finds
 * them, one by one instead of their median.
 */
export const syncEvents = (file: string, offset = 0): number[] => {
  const video = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", file]).toString().includes("video");
  if (video) {
    const out = execFileSync("ffmpeg", ["-v", "error", "-copyts", "-i", file, "-vf", "signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-", "-fps_mode", "passthrough", "-f", "null", "-"], { maxBuffer: 1 << 28 }).toString();
    const times: number[] = [];
    let bright = false;
    for (const [, pts, value] of out.matchAll(/pts_time:([\d.]+)\s*\nlavfi\.signalstats\.YAVG=([\d.]+)/g)) {
      const now = Number(value) > 100;
      if (now && !bright) times.push(Number(pts) + offset);
      bright = now;
    }
    return times;
  }
  const result = spawnSync("ffmpeg", ["-v", "info", "-copyts", "-i", file, "-af", "silencedetect=noise=-30dB:d=0.2", "-f", "null", "-"], { maxBuffer: 1 << 28 });
  return [...result.stderr.toString().matchAll(/silence_end: ([\d.]+)/g)].map((m) => Number(m[1]) + offset);
};

/**
 * When each beep of the sync pattern starts as a player hears it: the sound
 * decoded and its samples laid end to end, as a player plays them, whatever
 * the timestamps between them say (ffmpeg's own timestamps keep a gap that a
 * player does not). Seconds from the file's first sample plus `offset`.
 */
export const playedBeeps = (file: string, offset = 0): number[] => {
  const rate = 48_000;
  const raw = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", String(rate), "-f", "s16le", "-"], { maxBuffer: 1 << 30 });
  const samples = new Int16Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 2));
  const beeps: number[] = [];
  let quietSince = 0;
  for (let at = 0; at < samples.length; at++) {
    if (Math.abs(samples[at]!) < 1000) continue;
    if (at - quietSince > 0.2 * rate) beeps.push(at / rate + offset);
    quietSince = at;
  }
  return beeps;
};

/** For each beep, how far it is from the flash nearest it, in milliseconds (positive: the sound is late). */
export const beepAgainstFlash = (flashes: readonly number[], beeps: readonly number[]): { at: number; ms: number }[] =>
  beeps.flatMap((beep) => {
    const flash = flashes.reduce((best, f) => (Math.abs(f - beep) < Math.abs(best - beep) ? f : best), Infinity);
    return Math.abs(flash - beep) < 0.5 ? [{ at: flash, ms: (beep - flash) * 1000 }] : [];
  });

/** The per-frame checksums of a file's first stream, to compare what was recorded with what was sent. */
export const frameHashes = (file: string, kind: "video" | "audio"): string[] =>
  execFileSync("ffmpeg", ["-v", "error", "-i", file, "-map", kind === "video" ? "0:v:0" : "0:a:0", ...(kind === "video" ? ["-fps_mode", "passthrough"] : ["-c", "copy"]), "-f", "framemd5", "-"], { maxBuffer: 256 * 1024 * 1024 })
    .toString()
    .split("\n")
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split(",")[5]!.trim()); // the sixth column; side data, when a packet has any, follows it

/**
 * Compares what was recorded with what was sent, frame by frame: `matched`
 * recorded frames are the source's, in order, starting at the source's frame
 * `offset`; `skipped` source frames in between are not in the recording (lost
 * on the way); `foreign` recorded frames are not the source's next ones at all
 * (damaged, or not from it). A recording may start late and end early.
 */
export const matchingRun = (sent: string[], recorded: string[]): { matched: number; offset: number; skipped: number; foreign: number } => {
  const offset = recorded.length > 0 ? sent.indexOf(recorded[0]!) : -1;
  if (offset < 0) return { matched: 0, offset, skipped: 0, foreign: recorded.length };
  let at = offset;
  let matched = 0;
  let skipped = 0;
  let foreign = 0;
  for (const frame of recorded) {
    // Look a little ahead in the source for this frame: a few may have been lost.
    let ahead = 0;
    while (ahead < 50 && sent[(at + ahead) % sent.length] !== frame) ahead++;
    if (ahead === 50) {
      foreign++;
      continue;
    }
    skipped += ahead;
    at += ahead + 1;
    matched++;
  }
  return { matched, offset, skipped, foreign };
};

/** User + system CPU seconds, resident memory and thread count of a process. */
export const usage = (pid: number | undefined): { cpu: number; rssMb: number; threads: number } | undefined => {
  if (!pid) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    return {
      cpu: (Number(fields[11]) + Number(fields[12])) / 100,
      rssMb: Math.round(Number(status.match(/VmRSS:\s+(\d+)/)?.[1] ?? 0) / 1024),
      threads: Number(status.match(/Threads:\s+(\d+)/)?.[1] ?? 0),
    };
  } catch {
    return undefined;
  }
};

/** The host's process ids of the relay's three processes, found through Docker (the pids the relay reports are its container's). */
export const relayPids = (): { relay?: number; worker?: number; recorder?: number } => {
  const top = execFileSync("docker", ["--context", "default", "top", settings.container, "-eo", "pid,args"]).toString().split("\n").slice(1);
  const find = (pattern: RegExp) => {
    const line = top.find((l) => pattern.test(l) && !/docker-init|tini/.test(l)); // not the container's init, which carries the same words
    return line ? Number(line.trim().split(/\s+/)[0]) : undefined;
  };
  const relay = find(/node .*apps\/relay\/src\/main\.ts/);
  const worker = find(/mediasoup-worker/);
  const recorder = find(/recorder\.py/);
  return { ...(relay ? { relay } : {}), ...(worker ? { worker } : {}), ...(recorder ? { recorder } : {}) };
};

export const docker = (...args: string[]) => execFileSync("docker", ["--context", "default", ...args], { stdio: ["ignore", "pipe", "pipe"] }).toString();
