/**
 * Session assembly: from an ended session's raw recordings to previews in
 * the store and a recorded `assemble` command.
 *
 * The read models and commands are small fakes and the media store is the
 * local one. The first half runs real ffmpeg on a few seconds of generated
 * media; the second half replaces the media tools to check the bookkeeping
 * (queueing, skipping, cleaning up) without encoding anything.
 */
import { newId, type AssembledTrack, type Id } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cameraPreviewArgs,
  gamePreviewArgs,
  previewSize,
  probeArgs,
  type MediaTools,
} from "../src/assembly/media.ts";
import {
  assemblyIdempotencyKey,
  mixFor,
  offsetOf,
  placeTrack,
  referenceTrackOf,
  sessionDuration,
  toAssembledTrack,
} from "../src/assembly/plan.ts";
import { makeSessionAssemblyInProcess, SessionAssemblyWorkflow, type AssemblyOutcome } from "../src/assembly/SessionAssemblyWorkflow.ts";
import { MediaToolError, probe, type MediaInfo } from "../src/seed/ffmpeg.ts";
import { GAME_TONE, generateSessionMedia, micFrequency } from "../src/seed/generate.ts";
import { NotFound, SessionCommands, type CommandContext, type SessionCommandsShape } from "../src/services/Commands.ts";
import { MediaStore, MediaStoreError, mediaKeys, type MediaStoreShape } from "../src/services/MediaStore.ts";
import {
  ReadModels,
  type ReadModelsShape,
  type RecordedTrack,
  type SessionDetailRecord,
} from "../src/services/ReadModels.ts";
import { LiveKit } from "../src/services/LiveKit.ts";
import { SessionAssembly } from "../src/services/SessionAssembly.ts";
import { makeMediaStoreLocal } from "../src/testing/MediaStoreLocal.ts";
import { freshDatabase } from "../src/testing/postgres.ts";
import { testWorkflowEngine } from "../src/testing/workflows.ts";
import { workflows } from "../src/workflows/installed.ts";
import { WorkflowRuns, workflowRuns, type RunSummary } from "../src/workflows/runs.ts";

// ffmpeg is quick on these inputs, but the machine may be busy with other suites.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const exec = promisify(execFile);
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

// --- measuring sound, as in seedMedia.test.ts ---

const SAMPLE_RATE = 16000;

/** The file's first audio stream as mono samples at `SAMPLE_RATE`. */
const decodeAudio = async (path: string): Promise<Float32Array> => {
  const { stdout } = await exec(
    "ffmpeg",
    ["-v", "error", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "f32le", "-"],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
  );
  return new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 4));
};

/** How loud one frequency is between two times (a Goertzel filter over a Hann window). */
const loudness = (samples: Float32Array, frequency: number, from: number, to: number): number => {
  const start = Math.round(from * SAMPLE_RATE);
  const length = Math.round((to - from) * SAMPLE_RATE);
  let real = 0;
  let imaginary = 0;
  for (let n = 0; n < length; n++) {
    const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (length - 1));
    const value = (samples[start + n] ?? 0) * window;
    const angle = (2 * Math.PI * frequency * n) / SAMPLE_RATE;
    real += value * Math.cos(angle);
    imaginary -= value * Math.sin(angle);
  }
  return (4 * Math.hypot(real, imaginary)) / length;
};

/** Presentation times of the video's keyframes, in order. */
const keyframeTimes = async (path: string): Promise<number[]> => {
  const { stdout } = await exec("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", path,
  ]);
  return stdout
    .trim()
    .split("\n")
    .map((line) => line.split(","))
    .filter(([, flags]) => flags?.includes("K"))
    .map(([time]) => Number(time))
    .sort((a, b) => a - b);
};

// --- fakes ---

const unused = Effect.die("not used by session assembly");

/** Read models over a list of sessions a test can change while assembly runs. */
const readModelsOf = (sessions: Array<SessionDetailRecord>) => {
  const lookups: Array<string> = [];
  const service: ReadModelsShape = {
    listSessions: unused,
    getSession: (id) =>
      Effect.sync(() => {
        lookups.push(id);
        return sessions.find((candidate) => candidate.id === id);
      }),
    listSessionsWithStatus: (status) => Effect.sync(() => sessions.filter((candidate) => candidate.status === status)),
    getMatch: () => unused,
    listClips: () => unused,
    getClip: () => unused,
    listClipsWithStatus: () => unused,
    getPlayerByUser: () => unused,
    caughtUpTo: () => Effect.void,
    caughtUp: Effect.void,
  };
  return { service, lookups };
};

interface Assembled {
  readonly sessionId: Id;
  readonly input: Parameters<SessionCommandsShape["assemble"]>[1];
  readonly context: CommandContext;
}

/**
 * Records `assemble` commands. With `sessions`, a recorded command also
 * turns the session "ready", as the real projection would.
 */
const commandsFake = (options: { readonly sessions?: Array<SessionDetailRecord>; readonly notFound?: boolean } = {}) => {
  const assembled: Array<Assembled> = [];
  const service: SessionCommandsShape = {
    start: () => unused,
    publishFeed: () => unused,
    recordTrack: () => unused,
    addMarker: () => unused,
    end: () => unused,
    reassemble: () => unused,
    assemble: (sessionId, input, context) =>
      options.notFound
        ? Effect.fail(new NotFound({ kind: "session", id: sessionId }))
        : Effect.sync(() => {
            assembled.push({ sessionId, input, context });
            const index = options.sessions?.findIndex((candidate) => candidate.id === sessionId) ?? -1;
            if (index >= 0) options.sessions![index] = { ...options.sessions![index]!, status: "ready", tracks: input.tracks };
          }),
    rename: () => unused,
    delete: () => unused,
  };
  return { service, assembled };
};

const SESSION_START = Date.parse("2026-11-27T20:00:00.000Z");
/** A moment `seconds` after the session's start. */
const at = (seconds: number) => new Date(SESSION_START + seconds * 1000).toISOString();

const recorded = (
  sessionId: Id,
  kind: RecordedTrack["kind"],
  label: string,
  startsAt: number,
  extension: string,
  mimeType: string,
): RecordedTrack => {
  const trackId = newId();
  return {
    trackId,
    kind,
    label,
    startedAt: at(startsAt),
    // Deliberately far too late: assembly must measure the file, not trust this.
    endedAt: at(startsAt + 500),
    file: mediaKeys.original(sessionId, trackId, extension),
    mimeType,
  };
};

const sessionOf = (
  id: Id,
  recordedTracks: ReadonlyArray<RecordedTrack>,
  status: SessionDetailRecord["status"] = "assembling",
): SessionDetailRecord => ({
  id,
  title: "Friday",
  startedAt: at(0),
  status,
  clipCount: 0,
  tracks: [],
  markers: [],
  matches: [],
  recordedTracks,
});

let dir: string;
let store: MediaStoreShape;

interface Harness {
  readonly start: (sessionId: string) => Promise<void>;
  /** What an admin can do to a session's run (`workflows/runs.ts`). */
  readonly continueRun: (sessionId: Id) => Promise<RunSummary>;
  readonly restartRun: (sessionId: Id) => Promise<RunSummary>;
  readonly run: (sessionId: Id) => Promise<RunSummary | undefined>;
  /** The database this server's workflow engine keeps its runs in. */
  readonly databaseUrl: string;
  /** Resolves with the outcome of the next session whose turn ends. */
  readonly finished: () => Promise<{ readonly sessionId: Id; readonly outcome: AssemblyOutcome }>;
  /** What is in the temporary directory right now. */
  readonly leftovers: () => ReadonlyArray<string>;
}

/**
 * Builds the assembly layer over the given parts and runs `body` with it:
 * a server that starts, and stops when `body` ends (an assembly still
 * running is interrupted, as at shutdown). The workflow engine is the real
 * one on a test Postgres. Each server gets a database of its own unless
 * `given.databaseUrl` says it is the same server starting again.
 *
 * The waits between looks at a session are cut to nothing, and LiveKit says
 * nothing is recording: what the waiting does is in `assemblyFinish.test.ts`.
 */
const withAssembly = <A>(
  parts: {
    readonly readModels: ReadModelsShape;
    readonly commands: SessionCommandsShape;
    readonly media?: MediaStoreShape;
    readonly tools?: MediaTools;
  },
  body: (harness: Harness) => Promise<A>,
  given: { readonly databaseUrl?: string; readonly tempRoot?: string } = {},
): Promise<A> => {
  const tempRoot = given.tempRoot ?? mkdtempSync(join(dir, "tmp-"));
  const databaseUrl = given.databaseUrl ?? freshDatabase().url;
  const done: Array<{ sessionId: Id; outcome: AssemblyOutcome }> = [];
  const waiting: Array<(value: { sessionId: Id; outcome: AssemblyOutcome }) => void> = [];
  const layer = makeSessionAssemblyInProcess({
    tempRoot,
    attempts: 2,
    retryDelay: "1 millis",
    stepAttempts: 2,
    stepRetryDelay: () => "1 millis",
    waitTimes: { settleSeconds: 0, recordingSeconds: 0.02, emptySeconds: 0.02, goneSeconds: 0.01, goneLooks: 2 },
    ...(parts.tools === undefined ? {} : { tools: parts.tools }),
    onFinished: (sessionId, outcome) => {
      const next = waiting.shift();
      if (next) next({ sessionId, outcome });
      else done.push({ sessionId, outcome });
    },
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ReadModels, parts.readModels),
        Layer.succeed(MediaStore, parts.media ?? store),
        Layer.succeed(SessionCommands, parts.commands),
        Layer.succeed(LiveKit, { activeRecordings: () => Effect.succeed(0) } as never),
      ),
    ),
    Layer.provideMerge(workflowRuns(workflows)),
    Layer.provideMerge(testWorkflowEngine(databaseUrl)),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const assembly = yield* SessionAssembly;
      const runs = yield* WorkflowRuns;
      const idOf = (sessionId: Id) => Effect.runPromise(SessionAssemblyWorkflow.executionId({ sessionId }));
      return yield* Effect.promise(() =>
        body({
          start: (sessionId) => Effect.runPromise(assembly.start(sessionId as Id)),
          continueRun: async (sessionId) => Effect.runPromise(runs.resume("SessionAssembly", await idOf(sessionId))),
          restartRun: async (sessionId) => Effect.runPromise(runs.restart("SessionAssembly", await idOf(sessionId))),
          run: async (sessionId) => Effect.runPromise(runs.get("SessionAssembly", await idOf(sessionId))),
          databaseUrl,
          finished: () => {
            const ready = done.shift();
            return ready ? Promise.resolve(ready) : new Promise((resolve) => waiting.push(resolve));
          },
          leftovers: () => readdirSync(tempRoot),
        }),
      );
    }).pipe(Effect.provide(layer)),
  );
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// --- generated media, shared by the ffmpeg tests ---

const MEDIA_SECONDS = 3;
/** Local files to copy into the bucket as "recordings". */
const files = {
  gameWithAudio: "",
  gameVideo: "",
  gameAudio: "",
  cameraMp4: "",
  cameraWebm: "",
  resizingWebm: "",
  micAnn: "",
  micBo: "",
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "assembly-test-"));
  store = makeMediaStoreLocal(join(dir, "bucket"));
  const source = join(dir, "source");
  const media = await run(
    Effect.promise(() => exec("mkdir", ["-p", source])).pipe(
      Effect.andThen(
        generateSessionMedia({ directory: source, duration: MEDIA_SECONDS, cameras: ["Ann", "Bo"], mics: ["Ann", "Bo"] }),
      ),
    ),
  );
  files.gameWithAudio = media.game.path;
  files.cameraMp4 = media.cameras[0]!.path;
  files.micAnn = media.mics[0]!.path;
  files.micBo = media.mics[1]!.path;
  files.gameVideo = join(source, "game-video.mp4");
  files.gameAudio = join(source, "game-audio.ogg");
  files.cameraWebm = join(source, "camera.webm");
  files.resizingWebm = join(source, "resizing.webm");
  const ffmpeg = (...args: string[]) => exec("ffmpeg", ["-v", "error", "-y", ...args], { cwd: source });
  await Promise.all([
    // As LiveKit records a game feed: the picture in one file, the sound in another.
    ffmpeg("-i", media.game.path, "-an", "-c:v", "copy", files.gameVideo),
    ffmpeg("-i", media.game.path, "-vn", "-c:a", "libopus", "-b:a", "64k", files.gameAudio),
    // A camera recorded as VP8 in WebM, the other container real recordings come in.
    ffmpeg("-i", media.cameras[1]!.path, "-c:v", "libvpx", "-b:v", "400k", "-an", files.cameraWebm),
    // A camera whose picture changes size after one second: 640x480, then 320x180.
    (async () => {
      await ffmpeg("-f", "lavfi", "-i", "color=c=red:size=640x480:rate=30", "-t", "1", "-c:v", "libvpx", "-b:v", "300k", "big.webm");
      await ffmpeg("-f", "lavfi", "-i", "color=c=blue:size=320x180:rate=30", "-t", "1", "-c:v", "libvpx", "-b:v", "300k", "small.webm");
      writeFileSync(join(source, "parts.txt"), "file big.webm\nfile small.webm\n");
      await ffmpeg("-f", "concat", "-i", "parts.txt", "-c", "copy", files.resizingWebm);
    })(),
  ]);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Copies a local file into the bucket as a track's raw recording. */
const upload = (track: RecordedTrack, path: string) => run(store.putFile(track.file, path));

/** Assembles one session with real ffmpeg and waits for its turn to end. */
const assembleFor = async (session: SessionDetailRecord) => {
  const commands = commandsFake();
  const result = await withAssembly({ readModels: readModelsOf([session]).service, commands: commands.service }, async (harness) => {
    await harness.start(session.id);
    const finished = await harness.finished();
    return { outcome: finished.outcome, leftovers: harness.leftovers() };
  });
  return { ...result, assembled: commands.assembled };
};

// ---------------------------------------------------------------------------
// Plain logic
// ---------------------------------------------------------------------------

describe("assembly plan", () => {
  const info = (duration: number, video: boolean, audio: boolean): MediaInfo => ({
    duration,
    video: video ? { codec: "h264", width: 1920, height: 1080, fps: 60 } : undefined,
    audio: audio ? [{ codec: "opus", channels: 2 }] : [],
  });
  const sessionId = newId();
  const place = (kind: RecordedTrack["kind"], startsAt: number, media: MediaInfo) =>
    placeTrack(at(0), { recorded: recorded(sessionId, kind, kind, startsAt, "mp4", "video/mp4"), info: media });

  it("measures offsets from the session's start and clamps a track that starts before it", () => {
    expect(offsetOf(at(0), at(61.25))).toBe(61.25);
    expect(offsetOf(at(0), at(0))).toBe(0);
    expect(offsetOf(at(0), at(-4))).toBe(0);
    expect(offsetOf(at(0), "not a time")).toBe(0);
  });

  it("gives a preview to game pictures and cameras only", () => {
    expect(place("game", 0, info(10, true, false)).previewKind).toBe("game");
    expect(place("game", 0, info(10, false, true)).previewKind).toBe("none");
    expect(place("camera", 0, info(10, true, false)).previewKind).toBe("camera");
    expect(place("mic", 0, info(10, false, true)).previewKind).toBe("none");
  });

  it("mixes every track with sound at its shift against the game, leaving out ones that never overlap it", () => {
    const game = place("game", 100, info(50, true, true));
    const early = place("mic", 40, info(100, false, true)); // 40..140: starts 60 s before the game
    const late = place("mic", 120, info(10, false, true)); // starts 20 s into the game
    const before = place("mic", 10, info(20, false, true)); // 10..30: over before the game starts
    const after = place("mic", 150, info(20, false, true)); // starts as the game ends
    const camera = place("camera", 100, info(50, true, false));
    const mix = mixFor(game, [game, early, late, before, after, camera]);
    expect(mix).toEqual([
      { trackId: game.recorded.trackId, offset: 0, own: true },
      { trackId: early.recorded.trackId, offset: -60, own: false },
      { trackId: late.recorded.trackId, offset: 20, own: false },
    ]);
  });

  it("ends the session with its last track, and opens on the first game picture", () => {
    const mic = place("mic", 0, info(100, false, true));
    const gameAudio = place("game", 5, info(90, false, true));
    const game = place("game", 5, info(90, true, false));
    const camera = place("camera", 30, info(80, true, false));
    expect(sessionDuration([mic, gameAudio, game, camera])).toBe(110);
    expect(referenceTrackOf([mic, gameAudio, game, camera])).toBe(game.recorded.trackId);
    // No game picture: the first track.
    expect(referenceTrackOf([mic, camera])).toBe(mic.recorded.trackId);
    expect(referenceTrackOf([])).toBeUndefined();
  });

  it("records the raw file as the original, and a size only for a picture", () => {
    const game = place("game", 5, info(90, true, true));
    expect(toAssembledTrack(game, "preview-key")).toEqual({
      trackId: game.recorded.trackId,
      kind: "game",
      label: "game",
      offset: 5,
      original: game.recorded.file,
      preview: "preview-key",
      width: 1920,
      height: 1080,
      fps: 60,
      hasAudio: true,
    });
    const mic = { ...place("mic", 0, info(100, false, true)) };
    const withOwner = { ...mic, recorded: { ...mic.recorded, ownerUserId: "user-1" } };
    expect(toAssembledTrack(withOwner, undefined)).toEqual({
      trackId: mic.recorded.trackId,
      kind: "mic",
      label: "mic",
      ownerUserId: "user-1",
      offset: 0,
      original: mic.recorded.file,
      hasAudio: true,
    });
  });
});

describe("assembly ffmpeg arguments", () => {
  const timeout = ["-rw_timeout", "30000000"];
  /** The options directly before each `-i`, by input. */
  const optionsBeforeInputs = (args: ReadonlyArray<string>) =>
    args.flatMap((arg, index) => (arg === "-i" ? [{ input: args[index + 1]!, timed: args[index - 2] === "-rw_timeout" }] : []));

  it("puts a network read timeout before every link, and none before a local file", () => {
    const args = gamePreviewArgs({
      source: "https://bucket.example/game.mp4?sig=1",
      width: 1920,
      height: 1080,
      duration: 10,
      ownAudio: false,
      audio: [
        { source: "http://bucket.example/mic.ogg", offset: 2 },
        { source: "/tmp/local.ogg", offset: -1 },
      ],
      output: "/tmp/out.mp4",
    });
    expect(optionsBeforeInputs(args)).toEqual([
      { input: "https://bucket.example/game.mp4?sig=1", timed: true },
      { input: "http://bucket.example/mic.ogg", timed: true },
      { input: "/tmp/local.ogg", timed: false },
      { input: "anullsrc=channel_layout=stereo:sample_rate=48000", timed: false },
    ]);
    expect(args.join(" ")).toContain(timeout.join(" "));
    expect(probeArgs("https://bucket.example/a.mp4")).toEqual(expect.arrayContaining(timeout));
    expect(probeArgs("/tmp/a.mp4")).not.toContain("-rw_timeout");
    expect(cameraPreviewArgs({ source: "https://b.example/c.webm", width: 640, height: 480, output: "o.mp4" }).slice(0, 4)).toEqual([
      ...timeout,
      "-i",
      "https://b.example/c.webm",
    ]);
  });

  it("delays a late sound source and trims an early one", () => {
    const graph = gamePreviewArgs({
      source: "game.mp4",
      width: 1280,
      height: 720,
      duration: 10,
      ownAudio: true,
      audio: [
        { source: "late.ogg", offset: 2.5 },
        { source: "early.ogg", offset: -1.25 },
      ],
      output: "out.mp4",
    }).find((arg) => arg.includes("amix"))!;
    expect(graph).toMatch(/\[1:a:0\][^;]*adelay=delays=2500:all=1\[a0\]/);
    expect(graph).toMatch(/\[2:a:0\][^;]*atrim=start=1\.25,asetpts=PTS-STARTPTS\[a1\]/);
    expect(graph).toMatch(/\[own\]\[a0\]\[a1\]\[silence\]amix=inputs=4/);
  });

  it("keeps the picture's shape at the preview height, with even sides", () => {
    expect(previewSize({ width: 1920, height: 1080 }, 720)).toEqual({ width: 1280, height: 720 });
    expect(previewSize({ width: 640, height: 480 }, 360)).toEqual({ width: 480, height: 360 });
    expect(previewSize({ width: 1366, height: 768 }, 360)).toEqual({ width: 640, height: 360 });
  });
});

// ---------------------------------------------------------------------------
// With real ffmpeg
// ---------------------------------------------------------------------------

describe("SessionAssemblyInProcess with real ffmpeg", () => {
  describe("a night with a game picture, its separate sound, two cameras and two mics", () => {
    const sessionId = newId();
    // The session starts at 0; nobody is recorded for the first 0.4 s.
    const tracks = {
      micAnn: recorded(sessionId, "mic", "Ann", 0.4, "ogg", "audio/ogg"),
      game: recorded(sessionId, "game", "Switch", 1, "mp4", "video/mp4"),
      gameAudio: recorded(sessionId, "game", "Switch", 1, "ogg", "audio/ogg"),
      camAnn: { ...recorded(sessionId, "camera", "Ann", 1, "mp4", "video/mp4"), ownerUserId: "user-ann" },
      micBo: recorded(sessionId, "mic", "Bo", 1.5, "ogg", "audio/ogg"),
      camBo: recorded(sessionId, "camera", "Bo", 2.5, "webm", "video/webm"),
    };
    const session = sessionOf(sessionId, Object.values(tracks));
    let result: Awaited<ReturnType<typeof assembleFor>>;
    let elapsedMs = 0;
    const assembledTrack = (track: RecordedTrack): AssembledTrack =>
      result.assembled[0]!.input.tracks.find((candidate) => candidate.trackId === track.trackId)!;
    const previewPath = (track: RecordedTrack) => run(store.urlFor(mediaKeys.preview(sessionId, track.trackId)));

    beforeAll(async () => {
      await Promise.all([
        upload(tracks.micAnn, files.micAnn),
        upload(tracks.game, files.gameVideo),
        upload(tracks.gameAudio, files.gameAudio),
        upload(tracks.camAnn, files.cameraMp4),
        upload(tracks.micBo, files.micBo),
        upload(tracks.camBo, files.cameraWebm),
      ]);
      const began = Date.now();
      result = await assembleFor(session);
      elapsedMs = Date.now() - began;
      // A hint for the report: how long this small session takes here.
      console.info(`assembled ${MEDIA_SECONDS} s of 720p game, two cameras and three sound tracks in ${elapsedMs} ms`);
    });

    it("records one assemble command, as the system, under a key derived from the session", () => {
      expect(result.outcome).toBe("assembled");
      expect(result.assembled).toHaveLength(1);
      expect(result.assembled[0]!.sessionId).toBe(sessionId);
      expect(result.assembled[0]!.context).toEqual({
        cause: { _tag: "System" },
        idempotencyKey: assemblyIdempotencyKey(sessionId),
      });
      expect(assemblyIdempotencyKey(sessionId)).toContain(sessionId);
    });

    it("carries one track per recording, in order, each at the offset of its recorded start", () => {
      const assembled = result.assembled[0]!.input.tracks;
      expect(assembled.map((track) => track.trackId)).toEqual(Object.values(tracks).map((track) => track.trackId));
      expect(assembled.map((track) => track.offset)).toEqual([0.4, 1, 1, 1, 1.5, 2.5]);
      expect(assembled.map((track) => track.kind)).toEqual(["mic", "game", "game", "camera", "mic", "camera"]);
      expect(assembled.map((track) => track.label)).toEqual(["Ann", "Switch", "Switch", "Ann", "Bo", "Bo"]);
      expect(assembledTrack(tracks.camAnn).ownerUserId).toBe("user-ann");
      expect("ownerUserId" in assembledTrack(tracks.camBo)).toBe(false);
    });

    it("points each original at the raw recording, without copying it", async () => {
      for (const track of Object.values(tracks)) expect(assembledTrack(track).original).toBe(track.file);
      const keys = (await run(store.list(mediaKeys.session(sessionId)))).map((object) => object.key);
      // Six originals as uploaded, plus three previews: nothing else was written.
      expect(keys.filter((key) => key.includes("/original/"))).toHaveLength(6);
      expect(keys).toHaveLength(9);
    });

    it("takes sizes and frame rates from the files, MP4 and WebM alike", () => {
      expect(assembledTrack(tracks.game)).toMatchObject({ width: 1280, height: 720, fps: 30 });
      expect(assembledTrack(tracks.camAnn)).toMatchObject({ width: 640, height: 480, fps: 30 });
      expect(assembledTrack(tracks.camBo)).toMatchObject({ width: 640, height: 480, fps: 30 });
      for (const track of [tracks.micAnn, tracks.micBo, tracks.gameAudio]) {
        expect(assembledTrack(track)).not.toHaveProperty("width");
        expect(assembledTrack(track)).not.toHaveProperty("height");
        expect(assembledTrack(track)).not.toHaveProperty("fps");
      }
    });

    it("says which originals have sound", () => {
      expect(assembledTrack(tracks.game).hasAudio).toBe(false);
      expect(assembledTrack(tracks.gameAudio).hasAudio).toBe(true);
      expect(assembledTrack(tracks.micAnn).hasAudio).toBe(true);
      expect(assembledTrack(tracks.micBo).hasAudio).toBe(true);
      expect(assembledTrack(tracks.camAnn).hasAudio).toBe(false);
      expect(assembledTrack(tracks.camBo).hasAudio).toBe(false);
    });

    it("makes previews for the game picture and the cameras only, and each is in the store", async () => {
      for (const track of [tracks.game, tracks.camAnn, tracks.camBo]) {
        expect(assembledTrack(track).preview).toBe(mediaKeys.preview(sessionId, track.trackId));
        expect(existsSync(await previewPath(track))).toBe(true);
      }
      for (const track of [tracks.micAnn, tracks.micBo, tracks.gameAudio]) {
        expect(assembledTrack(track)).not.toHaveProperty("preview");
      }
    });

    it("makes the game preview 720p H.264 with a keyframe every second, as long as the game", async () => {
      const path = await previewPath(tracks.game);
      const info = await run(probe(path));
      expect(info.video).toEqual({ codec: "h264", width: 1280, height: 720, fps: 30 });
      expect(info.audio).toEqual([{ codec: "aac", channels: 2 }]);
      expect(info.duration).toBeCloseTo(MEDIA_SECONDS, 1);
      expect(await keyframeTimes(path)).toEqual([0, 1, 2]);
    });

    it("makes camera previews silent 360p H.264, from MP4 and from WebM", async () => {
      for (const track of [tracks.camAnn, tracks.camBo]) {
        const info = await run(probe(await previewPath(track)));
        expect(info.video).toEqual({ codec: "h264", width: 480, height: 360, fps: 30 });
        expect(info.audio).toEqual([]);
        expect(info.duration).toBeCloseTo(MEDIA_SECONDS, 1);
      }
    });

    it("mixes the game's separate sound and both mics under the game picture, each where it belongs", async () => {
      const samples = await decodeAudio(await previewPath(tracks.game));
      // The game's own tone, from the OGG recorded beside the picture.
      expect(loudness(samples, GAME_TONE, 0.5, 1.5)).toBeGreaterThan(0.09);

      // Each mic beeps for the first 0.2 s of every second of its own file.
      // Ann's mic started 0.6 s before the game, so her beeps fall at 0.4 and
      // 1.4 on the game's clock; a mic left unshifted would beep at 0 and 1.
      const ann = micFrequency(0);
      expect(loudness(samples, ann, 0.43, 0.57)).toBeGreaterThan(0.15);
      expect(loudness(samples, ann, 1.43, 1.57)).toBeGreaterThan(0.15);
      expect(loudness(samples, ann, 0.03, 0.17)).toBeLessThan(0.02);
      expect(loudness(samples, ann, 1.03, 1.17)).toBeLessThan(0.02);

      // Bo's mic started 0.5 s after the game: beeps at 0.5 and 1.5.
      const bo = micFrequency(1);
      expect(loudness(samples, bo, 0.53, 0.67)).toBeGreaterThan(0.15);
      expect(loudness(samples, bo, 1.53, 1.67)).toBeGreaterThan(0.15);
      expect(loudness(samples, bo, 0.03, 0.17)).toBeLessThan(0.02);
      expect(loudness(samples, bo, 1.03, 1.17)).toBeLessThan(0.02);
    });

    it("ends the session with its last track, measured from the file and not from the recorded end time", () => {
      // The last camera starts at 2.5 s and its file holds 3 s; the recorded end times say 500 s.
      expect(result.assembled[0]!.input.duration).toBeCloseTo(2.5 + MEDIA_SECONDS, 1);
    });

    it("opens on the game picture, not on the first track or the game's sound", () => {
      expect(result.assembled[0]!.input.referenceTrackId).toBe(tracks.game.trackId);
    });

    it("leaves the temporary directory empty", () => {
      expect(result.leftovers).toEqual([]);
    });

    it("writes the same keys and sends the same command when done a second time", async () => {
      const before = (await run(store.list(mediaKeys.session(sessionId)))).map((object) => object.key);
      const again = await assembleFor(session);
      expect(again.outcome).toBe("assembled");
      expect((await run(store.list(mediaKeys.session(sessionId)))).map((object) => object.key)).toEqual(before);
      expect(again.assembled[0]!.context).toEqual(result.assembled[0]!.context);
      expect(again.assembled[0]!.input.tracks.map((track) => [track.trackId, track.offset, track.preview])).toEqual(
        result.assembled[0]!.input.tracks.map((track) => [track.trackId, track.offset, track.preview]),
      );
    });
  });

  it("puts a game recording's own sound in its preview, and gives two game pictures the same mix", async () => {
    const sessionId = newId();
    const first = recorded(sessionId, "game", "Switch", 0, "mp4", "video/mp4");
    const second = recorded(sessionId, "game", "PC", 0, "mp4", "video/mp4");
    const mic = recorded(sessionId, "mic", "Ann", 0, "ogg", "audio/ogg");
    await Promise.all([upload(first, files.gameWithAudio), upload(second, files.gameVideo), upload(mic, files.micAnn)]);

    const { assembled } = await assembleFor(sessionOf(sessionId, [first, second, mic]));
    expect(assembled[0]!.input.tracks.map((track) => track.hasAudio)).toEqual([true, false, true]);
    expect(assembled[0]!.input.referenceTrackId).toBe(first.trackId);
    // Both pictures carry the first one's tone and the mic: the mix is the session's, not the track's.
    for (const track of [first, second]) {
      const samples = await decodeAudio(await run(store.urlFor(mediaKeys.preview(sessionId, track.trackId))));
      expect(loudness(samples, GAME_TONE, 0.5, 1.5)).toBeGreaterThan(0.09);
      expect(loudness(samples, micFrequency(0), 1.03, 1.17)).toBeGreaterThan(0.15);
    }
  });

  it("gives a camera whose picture changes size mid-file one fixed-size preview of the whole file", async () => {
    const sessionId = newId();
    const camera = recorded(sessionId, "camera", "Ann", 0, "webm", "video/webm");
    await upload(camera, files.resizingWebm);

    const { assembled } = await assembleFor(sessionOf(sessionId, [camera]));
    // The size the file starts with is the one recorded.
    expect(assembled[0]!.input.tracks[0]).toMatchObject({ width: 640, height: 480, preview: mediaKeys.preview(sessionId, camera.trackId) });
    expect(assembled[0]!.input.referenceTrackId).toBe(camera.trackId);
    const path = await run(store.urlFor(mediaKeys.preview(sessionId, camera.trackId)));
    const info = await run(probe(path));
    expect(info.video).toMatchObject({ width: 480, height: 360 });
    // Both halves made it: one second at each size.
    expect(info.duration).toBeCloseTo(2, 1);
    const { stdout } = await exec("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=width,height", "-of", "csv=p=0", path]);
    expect(new Set(stdout.trim().split("\n"))).toEqual(new Set(["480,360"]));
  });

  it("leaves out a track whose file is missing or is not media, and assembles the rest", async () => {
    const sessionId = newId();
    const mic = recorded(sessionId, "mic", "Ann", 0, "ogg", "audio/ogg");
    const missing = recorded(sessionId, "camera", "Gone", 1, "mp4", "video/mp4");
    const broken = recorded(sessionId, "game", "Broken", 2, "mp4", "video/mp4");
    const camera = recorded(sessionId, "camera", "Bo", 4, "webm", "video/webm");
    const junk = join(dir, "junk.mp4");
    writeFileSync(junk, "this is not a video");
    await Promise.all([upload(mic, files.micAnn), upload(broken, junk), upload(camera, files.cameraWebm)]);

    const { outcome, assembled, leftovers } = await assembleFor(sessionOf(sessionId, [mic, missing, broken, camera]));
    expect(outcome).toBe("assembled");
    expect(assembled).toHaveLength(1);
    expect(assembled[0]!.input.tracks.map((track) => track.trackId)).toEqual([mic.trackId, camera.trackId]);
    // With no game picture left, the viewer opens on the first track.
    expect(assembled[0]!.input.referenceTrackId).toBe(mic.trackId);
    expect(assembled[0]!.input.duration).toBeCloseTo(4 + MEDIA_SECONDS, 1);
    expect(leftovers).toEqual([]);
  });

  it("records nothing when every file is missing, and leaves no temporary files", async () => {
    const sessionId = newId();
    const session = sessionOf(sessionId, [
      recorded(sessionId, "game", "Switch", 0, "mp4", "video/mp4"),
      recorded(sessionId, "mic", "Ann", 0, "ogg", "audio/ogg"),
    ]);
    const { outcome, assembled, leftovers } = await assembleFor(session);
    expect(outcome).toBe("failed");
    expect(assembled).toEqual([]);
    expect(leftovers).toEqual([]);
    expect(await run(store.list(mediaKeys.session(sessionId)))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Bookkeeping, with stand-in media tools
// ---------------------------------------------------------------------------

/** A gate a test opens when it wants held-back work to go on. */
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, wait: Effect.promise(() => opened) };
};

/**
 * Media tools that encode nothing: every file is a 10-second 640x480 video,
 * and a "preview" is a few bytes. `hold` is waited on before each probe.
 */
const toolsFake = (
  behaviour: {
    readonly hold?: Effect.Effect<void>;
    readonly failPreviews?: boolean;
    /** Fail this many preview encodes, then succeed. */
    readonly failFirstPreviews?: number;
  } = {},
) => {
  const calls = { probe: 0, previews: 0, running: 0, mostAtOnce: 0 };
  /** Every temporary file a preview was written to. */
  const outputs: Array<string> = [];
  const preview = (output: string) =>
    Effect.suspend(() => {
      calls.previews++;
      outputs.push(output);
      // Something is on disk even when the encode fails, as with a real ffmpeg that dies part-way.
      writeFileSync(output, "preview");
      return behaviour.failPreviews || calls.previews <= (behaviour.failFirstPreviews ?? 0)
        ? Effect.fail(new MediaToolError({ tool: "ffmpeg", message: "encode failed reading https://bucket.example/a.mp4?X-Amz-Signature=secret" }))
        : Effect.void;
    });
  const tools: MediaTools = {
    probe: () =>
      Effect.gen(function* () {
        calls.probe++;
        calls.running++;
        calls.mostAtOnce = Math.max(calls.mostAtOnce, calls.running);
        if (behaviour.hold) yield* behaviour.hold;
        // Give another session the chance to overlap, were that allowed.
        yield* Effect.sleep("5 millis");
        calls.running--;
        return { duration: 10, video: { codec: "h264", width: 640, height: 480, fps: 30 }, audio: [] };
      }),
    gamePreview: (request) => preview(request.output),
    cameraPreview: (request) => preview(request.output),
  };
  return { tools, calls, outputs };
};

/** A session with one camera and one game picture whose files exist in the bucket. */
const smallSession = async (status: SessionDetailRecord["status"] = "assembling") => {
  const sessionId = newId();
  const camera = recorded(sessionId, "camera", "Ann", 2, "mp4", "video/mp4");
  const game = recorded(sessionId, "game", "Switch", 1, "mp4", "video/mp4");
  const stub = join(dir, "stub.bin");
  writeFileSync(stub, "raw");
  await Promise.all([upload(camera, stub), upload(game, stub)]);
  return { session: sessionOf(sessionId, [game, camera], status), camera, game };
};

describe("SessionAssemblyInProcess bookkeeping", () => {
  it("returns from start before the work is done", async () => {
    const { session } = await smallSession();
    const hold = gate();
    const fake = toolsFake({ hold: hold.wait });
    const commands = commandsFake();
    await withAssembly({ readModels: readModelsOf([session]).service, commands: commands.service, tools: fake.tools }, async (harness) => {
      await harness.start(session.id);
      // start has returned, and the first probe is still being held.
      await vi.waitFor(() => expect(fake.calls.probe).toBe(1));
      expect(commands.assembled).toEqual([]);
      expect(fake.calls.probe).toBe(1);
      hold.open();
      expect((await harness.finished()).outcome).toBe("assembled");
      expect(commands.assembled).toHaveLength(1);
    });
  });

  it("leaves alone a session that is still recording, is already ready, or does not exist", async () => {
    const recording = (await smallSession("recording")).session;
    const ready = (await smallSession("ready")).session;
    const fake = toolsFake();
    const commands = commandsFake();
    await withAssembly({ readModels: readModelsOf([recording, ready]).service, commands: commands.service, tools: fake.tools }, async (harness) => {
      for (const id of [recording.id, ready.id, newId()]) {
        await harness.start(id);
        expect(await harness.finished()).toEqual({ sessionId: id, outcome: "skipped" });
      }
      await harness.start("not an id");
      expect(harness.leftovers()).toEqual([]);
    });
    expect(fake.calls).toMatchObject({ probe: 0, previews: 0 });
    expect(commands.assembled).toEqual([]);
  });

  it("runs once when the same session is started twice while it is in progress", async () => {
    const { session } = await smallSession();
    const hold = gate();
    const fake = toolsFake({ hold: hold.wait });
    // The command does not make the session "ready" here, so a second run
    // would not be stopped by the status check: only by start itself.
    const commands = commandsFake();
    const readModels = readModelsOf([session]);
    await withAssembly({ readModels: readModels.service, commands: commands.service, tools: fake.tools }, async (harness) => {
      await harness.start(session.id);
      await harness.start(session.id);
      await pause(30);
      await harness.start(session.id);
      hold.open();
      await harness.finished();
      // Long enough for a second, queued run to have shown itself.
      await pause(100);
      expect(commands.assembled).toHaveLength(1);
      expect(fake.calls.probe).toBe(2);
      expect(fake.calls.previews).toBe(2);
    });
  });

  it("does nothing when a finished session is started again, and assembles it again when an admin restarts its run", async () => {
    const { session } = await smallSession();
    const commands = commandsFake();
    const fake = toolsFake();
    await withAssembly({ readModels: readModelsOf([session]).service, commands: commands.service, tools: fake.tools }, async (harness) => {
      await harness.start(session.id);
      await harness.finished();
      await vi.waitFor(async () => expect(await harness.run(session.id)).toMatchObject({ status: "done", detail: "assembled" }));
      // One session is one run: started again, it is still the run that finished.
      await harness.start(session.id);
      await pause(150);
      expect(commands.assembled).toHaveLength(1);
      expect(fake.calls).toMatchObject({ probe: 2, previews: 2 });

      // A restart is a new run for the same session: nothing stored, so it does it all again, under the same key.
      const restarted = await harness.restartRun(session.id);
      expect(restarted).toMatchObject({ subject: JSON.stringify({ sessionId: session.id, attempt: 1 }) });
      await harness.finished();
      expect(commands.assembled).toHaveLength(2);
      expect(commands.assembled[1]!.context.idempotencyKey).toBe(commands.assembled[0]!.context.idempotencyKey);
      expect(fake.calls).toMatchObject({ probe: 4, previews: 4 });
    });
  });

  it("does not assemble again a session that is ready", async () => {
    const { session } = await smallSession();
    const sessions = [session];
    const commands = commandsFake({ sessions });
    const fake = toolsFake();
    await withAssembly({ readModels: readModelsOf(sessions).service, commands: commands.service, tools: fake.tools }, async (harness) => {
      await harness.start(session.id);
      expect((await harness.finished()).outcome).toBe("assembled");
      await harness.start(session.id);
      await pause(150);
      expect(commands.assembled).toHaveLength(1);
      expect(fake.calls).toMatchObject({ probe: 2, previews: 2 });
    });
  });

  it("assembles two sessions without ever measuring or encoding two things at once", async () => {
    const first = (await smallSession()).session;
    const second = (await smallSession()).session;
    const sessions = [first, second];
    const commands = commandsFake({ sessions });
    const fake = toolsFake();
    await withAssembly({ readModels: readModelsOf(sessions).service, commands: commands.service, tools: fake.tools }, async (harness) => {
      await harness.start(first.id);
      await harness.start(second.id);
      const finished = [await harness.finished(), await harness.finished()];
      expect(finished.map((entry) => entry.outcome)).toEqual(["assembled", "assembled"]);
      expect(finished.map((entry) => entry.sessionId).sort()).toEqual([first.id, second.id].sort());
    });
    // Two sessions of two files each were measured, never two at once.
    expect(fake.calls.probe).toBe(4);
    expect(fake.calls.mostAtOnce).toBe(1);
  });

  it("tries a failed encode again before giving up on the track", async () => {
    const { session, game, camera } = await smallSession();
    const fake = toolsFake({ failFirstPreviews: 1 });
    const commands = commandsFake();
    await withAssembly({ readModels: readModelsOf([session]).service, commands: commands.service, tools: fake.tools }, async (harness) => {
      await harness.start(session.id);
      expect((await harness.finished()).outcome).toBe("assembled");
      expect(harness.leftovers()).toEqual([]);
    });
    // The game's first encode failed and its second worked; then the camera's.
    expect(fake.calls.previews).toBe(3);
    expect(commands.assembled[0]!.input.tracks.map((track) => [track.trackId, track.preview])).toEqual([
      [game.trackId, mediaKeys.preview(session.id, game.trackId)],
      [camera.trackId, mediaKeys.preview(session.id, camera.trackId)],
    ]);
  });

  it("records nothing and removes its temporary files when no preview can be encoded", async () => {
    const { session } = await smallSession();
    const fake = toolsFake({ failPreviews: true });
    const commands = commandsFake();
    await withAssembly({ readModels: readModelsOf([session]).service, commands: commands.service, tools: fake.tools }, async (harness) => {
      await harness.start(session.id);
      expect((await harness.finished()).outcome).toBe("failed");
      expect(harness.leftovers()).toEqual([]);
    });
    // Files were written (two tracks, two attempts each) and every one is gone.
    expect(fake.outputs).toHaveLength(4);
    expect(fake.outputs.filter((path) => existsSync(path))).toEqual([]);
    expect(commands.assembled).toEqual([]);
    expect(await run(store.list(`sessions/${session.id}/preview/`))).toEqual([]);
  });

  it("parks the assembly, and cleans up, when a preview cannot be saved", async () => {
    const { session } = await smallSession();
    const media: MediaStoreShape = { ...store, putFile: () => Effect.fail(new MediaStoreError({ message: "bucket is down" })) };
    const fake = toolsFake();
    const commands = commandsFake();
    await withAssembly({ readModels: readModelsOf([session]).service, commands: commands.service, tools: fake.tools, media }, async (harness) => {
      await harness.start(session.id);
      expect((await harness.finished()).outcome).toBe("failed");
      expect(harness.leftovers()).toEqual([]);
      // The run says which step failed and why, in words fit for an admin page.
      await vi.waitFor(async () =>
        expect(await harness.run(session.id)).toMatchObject({ status: "failed", lastStep: expect.stringMatching(/^preview\//) }),
      );
      expect((await harness.run(session.id))!.detail).toMatch(/bucket is down/);
    });
    expect(fake.outputs.filter((path) => existsSync(path))).toEqual([]);
    expect(commands.assembled).toEqual([]);
  });

  it("goes on from the track that failed, and no earlier, when an admin continues a parked assembly", async () => {
    const { session, game, camera } = await smallSession();
    // Storage is down for the second preview (the camera's), then comes back.
    let down = false;
    let saved = 0;
    const media: MediaStoreShape = {
      ...store,
      putFile: (key, path, options) =>
        Effect.suspend(() => (down || ++saved === 2 ? ((down = true), Effect.fail(new MediaStoreError({ message: "bucket is down" }))) : store.putFile(key, path, options))),
    };
    const fake = toolsFake();
    const commands = commandsFake();
    await withAssembly({ readModels: readModelsOf([session]).service, commands: commands.service, tools: fake.tools, media }, async (harness) => {
      await harness.start(session.id);
      expect((await harness.finished()).outcome).toBe("failed");
      expect(fake.calls).toMatchObject({ probe: 2 });
      const encodedBefore = fake.calls.previews;
      await vi.waitFor(async () => expect(await harness.run(session.id)).toMatchObject({ status: "failed" }));

      down = false;
      saved = 2;
      await harness.continueRun(session.id);
      expect((await harness.finished()).outcome).toBe("assembled");
      // Only the camera was encoded again: nothing was measured twice, and the game's preview was kept.
      expect(fake.calls.probe).toBe(2);
      expect(fake.calls.previews).toBe(encodedBefore + 1);
      expect(harness.leftovers()).toEqual([]);
    });
    expect(commands.assembled).toHaveLength(1);
    expect(commands.assembled[0]!.input.tracks.map((track) => [track.trackId, track.preview])).toEqual([
      [game.trackId, mediaKeys.preview(session.id, game.trackId)],
      [camera.trackId, mediaKeys.preview(session.id, camera.trackId)],
    ]);
  });

  it("removes the previews it uploaded when the session was deleted meanwhile", async () => {
    const { session } = await smallSession();
    const sessions = [session];
    const fake = toolsFake();
    // Deleted between the first lookup and the command: the command says so, and so do the read models.
    const readModels = readModelsOf(sessions);
    const commands: SessionCommandsShape = {
      ...commandsFake().service,
      assemble: (sessionId) =>
        Effect.suspend(() => {
          sessions.length = 0;
          return Effect.fail(new NotFound({ kind: "session", id: sessionId }));
        }),
    };
    await withAssembly({ readModels: readModels.service, commands, tools: fake.tools }, async (harness) => {
      await harness.start(session.id);
      // Not a failure: there is no session left to assemble.
      expect((await harness.finished()).outcome).toBe("skipped");
    });
    expect(await run(store.list(`sessions/${session.id}/preview/`))).toEqual([]);
    // The raw recordings are not assembly's to delete.
    expect(await run(store.list(`sessions/${session.id}/original/`))).toHaveLength(2);
  });

  it("keeps the previews when the command fails but the session is still there", async () => {
    const { session } = await smallSession();
    const commands = commandsFake({ notFound: true });
    await withAssembly({ readModels: readModelsOf([session]).service, commands: commands.service, tools: toolsFake().tools }, async (harness) => {
      await harness.start(session.id);
      expect((await harness.finished()).outcome).toBe("failed");
    });
    // A retry will overwrite them; deleting them would gain nothing.
    expect(await run(store.list(`sessions/${session.id}/preview/`))).toHaveLength(2);
  });

  it("stops and cleans up when the server shuts down mid-assembly, and goes on from that track at the next start", async () => {
    const { session } = await smallSession();
    const commands = commandsFake();
    let databaseUrl = "";
    let tempRootEntries: () => ReadonlyArray<string> = () => [];
    const never: MediaTools = {
      ...toolsFake().tools,
      gamePreview: (request) =>
        Effect.suspend(() => {
          writeFileSync(request.output, "half a preview");
          return Effect.never;
        }),
    };
    await withAssembly({ readModels: readModelsOf([session]).service, commands: commands.service, tools: never }, async (harness) => {
      await harness.start(session.id);
      // Wait until the encode that never ends has begun.
      await vi.waitFor(() => expect(harness.leftovers()).toHaveLength(1));
      tempRootEntries = harness.leftovers;
      databaseUrl = harness.databaseUrl;
    });
    // The layer is closed: the assembly was interrupted, recorded nothing, and removed its directory.
    expect(commands.assembled).toEqual([]);
    expect(tempRootEntries()).toEqual([]);

    // The server starts again, and nobody asks for the session: the engine goes on with the run.
    const fake = toolsFake();
    await withAssembly(
      { readModels: readModelsOf([session]).service, commands: commands.service, tools: fake.tools },
      async (harness) => expect((await harness.finished()).outcome).toBe("assembled"),
      { databaseUrl },
    );
    expect(commands.assembled).toHaveLength(1);
    // Both recordings had been measured before the stop; neither was measured again.
    expect(fake.calls).toMatchObject({ probe: 0, previews: 2 });
  });
});
