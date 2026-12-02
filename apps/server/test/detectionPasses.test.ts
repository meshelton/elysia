/**
 * The detector connected (DECISIONS.md D47): the decisions of both passes as
 * plain functions, the child-process runner against small stand-in
 * programs, and the offline pass as a workflow on a real Postgres with the
 * event log, projections, the Smash module and the engine.
 */
import { newId, relayRunAt, type AssembledTrack, type Id, type Observation, type RelaySource, type RelayTrackFacts } from "@smash-clips/core";
import { SMASH_MODULE_ID, gameObservations, smashModule, type SyntheticGame } from "@smash-clips/module-smash";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readConfig } from "../src/app/config.ts";
import { failuresAfter, liveFeedKey, liveFeedOf, liveOffsetSeconds, readerPorts, restartDelayMs } from "../src/detection/live.ts";
import { detectorFor, offlineFeedOf, parseObservationLine, runDetectorProgram } from "../src/detection/program.ts";
import { offlineRunId, planDetection, sessionDetection, SessionDetectionWorkflow } from "../src/detection/SessionDetectionWorkflow.ts";
import { MatchCommandsDirect, PlayerCommandsDirect, SessionCommandsDirect } from "../src/domain/index.ts";
import { EventStoreMigrations, EventStorePostgres } from "../src/eventstore/index.ts";
import { ModuleServicesLive } from "../src/modules/installed.ts";
import { readModelsPostgres } from "../src/projections/index.ts";
import { SessionCommands } from "../src/services/Commands.ts";
import { Detection } from "../src/services/Detection.ts";
import { MediaStore } from "../src/services/MediaStore.ts";
import { ReadModels } from "../src/services/ReadModels.ts";
import { SmashReads } from "../src/smash/index.ts";
import { makeMediaStoreLocal } from "../src/testing/MediaStoreLocal.ts";
import { freshDatabase } from "../src/testing/postgres.ts";
import { testPostgres } from "../src/testing/workflows.ts";
import { workflowEngine } from "../src/workflows/engine.ts";
import { sessionAssembledTrigger } from "../src/workflows/installed.ts";
import { WorkflowRuns, workflowRuns } from "../src/workflows/runs.ts";
import { workflowTriggers } from "../src/workflows/triggers.ts";

vi.setConfig({ testTimeout: 60_000 });

const root = mkdtempSync(join(tmpdir(), "detection-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const system = { cause: { _tag: "System" as const } };

const track = (overrides: Partial<AssembledTrack>): AssembledTrack => ({
  trackId: newId(),
  kind: "game",
  label: "Smash",
  offset: 0,
  original: `sessions/x/original/${newId()}.mp4`,
  hasAudio: false,
  ...overrides,
});

const facts = (source: RelaySource, overrides: Partial<RelayTrackFacts> = {}): RelayTrackFacts => ({
  id: newId(),
  room: newId(),
  peerId: "feed:u-1:f-1",
  ownerUserId: "u-1",
  ownerName: "Shelly",
  source,
  origin: "obs",
  feed: "Smash",
  label: source === "game" ? "Smash" : "Smash audio",
  startedAtMs: 1_796_000_000_000,
  codec: source === "game" ? { mimeType: "video/H264", clockRate: 90000 } : { mimeType: "audio/opus", clockRate: 48000, channels: 2 },
  simulcastLayers: 1,
  run: relayRunAt(1_796_000_000_000),
  ...overrides,
});

describe("which recordings the offline pass reads", () => {
  it("the earliest game picture, with its own sound or the relay's sound track of the same feed", () => {
    const picture = track({ width: 1280, height: 720, offset: 2 });
    const sound = track({ label: "Smash audio", hasAudio: true, offset: 2.4 });
    const camera = track({ kind: "camera", label: "Shelly", width: 640 });
    expect(offlineFeedOf([camera, sound, picture])).toEqual({ picture, sound });
    // LiveKit's recordings: the picture's file has the sound in it.
    const both = track({ width: 1280, hasAudio: true });
    expect(offlineFeedOf([both, sound])).toEqual({ picture: both });
    // Of two feeds, the one recorded longest (a feed restarted leaves a short one behind), else the earlier.
    const short = track({ width: 1280, offset: 0.5 });
    const second = track({ label: "Smash audio", hasAudio: true, offset: 0.6 });
    expect(offlineFeedOf([short, second, picture, sound], new Map([[short.trackId, 40], [picture.trackId, 1200]]))).toEqual({ picture, sound });
    expect(offlineFeedOf([track({ width: 1280, offset: 50 }), picture])?.picture).toBe(picture);
    // A night with no game picture has nothing to read.
    expect(offlineFeedOf([camera, sound])).toBeUndefined();
  });

  it("only a ready night of a game with a detector installed here, saying why not otherwise", () => {
    const modules = { all: [smashModule], get: () => smashModule, registry: undefined as never };
    const programs = { smash: "/opt/smash-detect" };
    const tracks = [track({ width: 1280, offset: 1.5 }), track({ label: "Smash audio", hasAudio: true, offset: 1.7 })];
    const ready = { status: "ready", moduleId: "smash", tracks };
    expect(planDetection(ready, modules, programs, undefined)).toMatchObject({
      _tag: "Run", moduleId: "smash", feedId: tracks[0]!.trackId, offset: 1.5, picture: tracks[0]!.original, sound: { key: tracks[1]!.original },
    });
    expect((planDetection(ready, modules, programs, undefined) as { sound: { offsetSeconds: number } }).sound.offsetSeconds).toBeCloseTo(0.2);
    const reason = (plan: ReturnType<typeof planDetection>) => (plan._tag === "Skip" ? plan.reason : "run");
    expect(reason(planDetection(undefined, modules, programs, undefined))).toBe("the session is gone");
    expect(reason(planDetection({ ...ready, status: "assembling" }, modules, programs, undefined))).toBe("the session is not assembled");
    expect(reason(planDetection({ status: "ready", tracks }, modules, programs, undefined))).toBe("the session is a night of no game");
    // An admin can say which game a night of no game was.
    expect(reason(planDetection({ status: "ready", tracks }, modules, programs, "smash"))).toBe("run");
    expect(reason(planDetection(ready, modules, programs, "factorio"))).toBe("the session is a night of smash, not factorio");
    expect(reason(planDetection({ ...ready, moduleId: "factorio" }, modules, programs, undefined))).toBe("no detector for factorio is installed here");
    expect(reason(planDetection(ready, modules, {}, undefined))).toBe("no detector for smash is installed here");
    expect(reason(planDetection({ ...ready, tracks: [] }, modules, programs, undefined))).toBe("the session has no game feed");
    expect(detectorFor([smashModule], programs, undefined)).toBeUndefined();
  });

  it("reads a detector's lines, and passes over what is not an observation", () => {
    expect(parseObservationLine('{"kind":"go","at":12.5,"data":{"sources":["sound"]}}')).toEqual({ kind: "go", at: 12.5, data: { sources: ["sound"] } });
    expect(parseObservationLine('{"kind":"go","at":12.5}')).toEqual({ kind: "go", at: 12.5, data: {} });
    for (const line of ["", "ready", "{", '{"kind":"go"}', '{"kind":3,"at":1}', '{"kind":"go","at":"1"}']) expect(parseObservationLine(line)).toBeUndefined();
  });
});

describe("which feed the live pass watches", () => {
  it("the first game picture published, with the sound of the same feed from the same publisher", () => {
    const picture = facts("game");
    const sound = facts("game-audio");
    const later = facts("game", { startedAtMs: picture.startedAtMs + 5000, peerId: "u-2", feed: "Switch" });
    const otherSound = facts("game-audio", { peerId: "u-2", feed: "Switch" });
    const camera = facts("camera", { feed: undefined as never, peerId: "u-1" });
    const live = (list: ReadonlyArray<RelayTrackFacts>) => list.map((each) => ({ track: each }));
    expect(liveFeedOf(live([camera, otherSound, later, sound, picture]))).toEqual({ picture, sound });
    expect(liveFeedOf(live([later, otherSound]))).toEqual({ picture: later, sound: otherSound });
    expect(liveFeedOf(live([picture]))).toEqual({ picture });
    expect(liveFeedOf(live([camera, sound]))).toBeUndefined();
    // Sound that comes or goes makes it another feed: the detector starts over.
    expect(liveFeedKey({ picture })).not.toBe(liveFeedKey({ picture, sound }));
    expect(liveFeedKey(undefined)).toBeUndefined();
  });

  it("times on the feed's own timeline, placed by its start on the relay's clock", () => {
    const picture = facts("game");
    expect(liveOffsetSeconds(new Date(picture.startedAtMs - 48_478).toISOString(), picture)).toBeCloseTo(48.478);
    // Never before the night's zero.
    expect(liveOffsetSeconds(new Date(picture.startedAtMs + 1000).toISOString(), picture)).toBe(0);
  });

  it("starts a detector that stopped again at once, then waits longer each time, and forgives one that ran a while", () => {
    expect([0, 1, 2, 3, 6, 10].map(restartDelayMs)).toEqual([0, 2000, 4000, 8000, 60_000, 60_000]);
    expect(failuresAfter(3, 10_000)).toBe(4);
    expect(failuresAfter(3, 6 * 60_000)).toBe(1);
    expect(readerPorts(47800, 0)).toEqual({ picture: 47800, sound: 47802 });
    expect(readerPorts(47800, 2)).toEqual({ picture: 47808, sound: 47810 });
  });
});

/** A stand-in detector: a script that prints observations, and maybe dies. */
const program = (name: string, body: string): string => {
  const path = join(root, name);
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};

describe("running a detector program", () => {
  it("hands its observations on in batches, as they come, and says how it ended", async () => {
    const path = program("five.mjs", `for (let i = 0; i < 5; i++) console.log(JSON.stringify({ kind: "go", at: i, data: {} })); console.log("not one"); console.error("bye");`);
    const batches: Array<ReadonlyArray<Observation>> = [];
    const logs: Array<string> = [];
    const result = await Effect.runPromise(
      runDetectorProgram({ command: path, args: [], batch: 2, onObservations: (batch) => Effect.sync(() => void batches.push(batch)), onLog: (line) => void logs.push(line) }),
    );
    expect(result).toMatchObject({ observations: 5, exitCode: 0 });
    expect(batches.map((batch) => batch.map((each) => each.at))).toEqual([[0, 1], [2, 3], [4]]);
    expect(logs).toEqual(["bye"]);
  });

  it("a crash is a failure that names it, without the query of any link it printed, after what came before was handed on", async () => {
    const path = program("crash.mjs", `console.log(JSON.stringify({ kind: "go", at: 1, data: {} })); console.error("could not read https://bucket/x.mp4?X-Amz-Signature=secret"); process.kill(process.pid, "SIGSEGV");`);
    const seen: Array<number> = [];
    const exit = await Effect.runPromiseExit(runDetectorProgram({ command: path, args: [], onObservations: (batch) => Effect.sync(() => void seen.push(...batch.map((each) => each.at))) }));
    expect(seen).toEqual([1]);
    expect(JSON.stringify(exit)).toContain("killed by SIGSEGV");
    expect(JSON.stringify(exit)).not.toContain("secret");
    const missing = await Effect.runPromiseExit(runDetectorProgram({ command: join(root, "nothing-here"), args: [], onObservations: () => Effect.void }));
    expect(missing._tag).toBe("Failure");
  });

  it("with a time limit, hands on what there is when nothing more comes for a while (live)", async () => {
    const path = program("slow.mjs", `console.log(JSON.stringify({ kind: "go", at: 1, data: {} })); setTimeout(() => console.log(JSON.stringify({ kind: "game-set", at: 2, data: {} })), 600);`);
    const times: Array<number> = [];
    const started = Date.now();
    await Effect.runPromise(runDetectorProgram({ command: path, args: [], batch: 50, flushAfterMs: 100, onObservations: () => Effect.sync(() => void times.push(Date.now() - started)) }));
    expect(times).toHaveLength(2);
    expect(times[0]!).toBeLessThan(500);
  });
});

// ---------------------------------------------------------------------------
// The offline pass as a workflow
// ---------------------------------------------------------------------------

const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of servers.splice(0)) await stop();
});

const game = (start: number): SyntheticGame => ({
  start,
  end: start + 95,
  stocks: 2,
  players: [
    { port: 1, name: "shelly", character: "roy" },
    { port: 2, name: "szunami", character: "mii-brawler" },
  ],
  kos: [
    { at: start + 30, port: 2, by: 1 },
    { at: start + 61, port: 1, by: 2 },
    { at: start + 94.5, port: 2, by: 1 },
  ],
});

/**
 * A stand-in for `smash-detect` over a recording: prints two games, the
 * first 0.5 s later than the live run saw it. With a marker file it dies
 * half way the first time, as a native crash would.
 */
const offlineProgram = (crashOnce: boolean) => {
  const lines = [...gameObservations({ ...game(100), start: 100.5 }), ...gameObservations(game(300))].map((each) => JSON.stringify(each));
  const marker = join(root, `crashed-${newId()}`);
  return program(
    `offline-${newId()}.mjs`,
    `import { existsSync, writeFileSync } from "node:fs";
const lines = ${JSON.stringify(lines)};
const crash = ${crashOnce} && !existsSync(${JSON.stringify(marker)});
if (!process.argv[2] || process.argv[3] !== "--threads") { console.error("not called as smash-detect: " + process.argv.slice(2).join(" ")); process.exit(2); }
for (const [n, line] of lines.entries()) {
  if (crash && n === 10) { writeFileSync(${JSON.stringify(marker)}, "x"); process.kill(process.pid, "SIGABRT"); }
  console.log(line);
}`,
  );
};

const startServer = (programPath: string) => {
  const directory = mkdtempSync(join(root, "world-"));
  const bucket = join(directory, "bucket");
  mkdirSync(bucket);
  const databaseUrl = freshDatabase().url;
  const registered = sessionDetection({ programs: { [SMASH_MODULE_ID]: programPath } });
  const layer = Layer.mergeAll(
    workflowTriggers([sessionAssembledTrigger], { pollInterval: "20 millis" }),
    workflowRuns([SessionDetectionWorkflow as never]),
  ).pipe(
    Layer.provideMerge(registered),
    Layer.provideMerge(Layer.succeed(MediaStore, makeMediaStoreLocal(bucket))),
    Layer.provideMerge(workflowEngine({ pollInterval: "100 millis", shutdownGrace: "50 millis" })),
    Layer.provideMerge(Layer.mergeAll(ModuleServicesLive, SessionCommandsDirect, PlayerCommandsDirect, MatchCommandsDirect)),
    Layer.provideMerge(readModelsPostgres({ pollInterval: "20 millis" })),
    Layer.provideMerge(EventStorePostgres),
    Layer.provideMerge(EventStoreMigrations),
    Layer.provideMerge(testPostgres(databaseUrl, { maxConnections: 8 })),
  );
  const runtime = ManagedRuntime.make(layer);
  servers.push(() => runtime.dispose());
  return { run: runtime.runPromise, bucket };
};
type Server = ReturnType<typeof startServer>;

/** A night of Smash (or of no game) seen live, then assembled with one game feed in two files, as on the relay. */
const assembledNight = async (server: Server, moduleId: string | undefined) => {
  const sessionId = newId();
  const picture = track({ width: 1280, height: 720, offset: 0, original: `sessions/${sessionId}/original/picture.mp4` });
  const sound = track({ label: "Smash audio", hasAudio: true, offset: 0.02, original: `sessions/${sessionId}/original/sound.mp4` });
  mkdirSync(join(server.bucket, "sessions", sessionId, "original"), { recursive: true });
  for (const each of [picture, sound]) writeFileSync(join(server.bucket, each.original), "not really a recording");
  await server.run(
    Effect.gen(function* () {
      const sessions = yield* SessionCommands;
      const detection = yield* Detection;
      const startedAt = new Date("2026-11-30T21:00:00Z");
      yield* sessions.start({ sessionId, title: "Friday", startedAt, ...(moduleId === undefined ? {} : { moduleId }) }, system);
      if (moduleId !== undefined) {
        yield* detection.observe({ sessionId, feedId: picture.trackId, runId: "live", moduleId, observations: gameObservations(game(100)) });
      }
      yield* sessions.end(sessionId, { endedAt: new Date(startedAt.getTime() + 600_000) }, system);
      yield* sessions.assemble(sessionId, { duration: 600, referenceTrackId: picture.trackId, tracks: [picture, sound] }, system);
    }),
  );
  return { sessionId, picture };
};

const matchesOf = (server: Server, sessionId: Id) =>
  server.run(
    Effect.gen(function* () {
      yield* (yield* ReadModels).caughtUp;
      return (yield* (yield* SmashReads).sessionMatches(sessionId)) ?? [];
    }),
  );

const eventually = async <A>(look: () => Promise<A>, good: (value: A) => boolean, what: string, timeoutMs = 30_000): Promise<A> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await look();
    if (good(value)) return value;
    if (Date.now() > deadline) throw new Error(`still waiting for ${what}: ${JSON.stringify(value).slice(0, 400)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

describe("the offline pass", () => {
  it("watches an assembled night's game feed, survives a detector that crashes, and replaces the live run keeping the match's id", async () => {
    const server = startServer(offlineProgram(true));
    const { sessionId } = await assembledNight(server, "smash");
    const live = await matchesOf(server, sessionId);
    expect(live.map((match) => match.runId)).toEqual(["live"]);

    const after = await eventually(() => matchesOf(server, sessionId), (matches) => matches.length === 2 && matches.every((match) => match.runId === offlineRunId(undefined) && match.endedAt !== undefined), "the offline run to count");
    expect(after[0]!.id).toBe(live[0]!.id);
    expect(after.map((match) => [match.startedAt, match.endedAt])).toEqual([[100.5, 195], [300, 395]]);
    expect(after.map((match) => match.players.map((player) => player.character))).toEqual([["roy", "mii-brawler"], ["roy", "mii-brawler"]]);
  });

  it("does nothing for a night of no game, until an admin says which game it was", async () => {
    const path = offlineProgram(false);
    const server = startServer(path);
    const { sessionId } = await assembledNight(server, undefined);
    const runs = () => server.run(Effect.flatMap(WorkflowRuns, (service) => service.list()));
    await eventually(runs, (list) => list.some((run) => run.workflow === "SessionDetection" && run.status === "done"), "the run to skip the night");
    expect(await matchesOf(server, sessionId)).toEqual([]);

    const started = await server.run(Effect.flatMap(WorkflowRuns, (service) => service.start(SessionDetectionWorkflow as never, { sessionId, moduleId: "smash" })));
    expect(started.subject).toContain(sessionId);
    const matches = await eventually(() => matchesOf(server, sessionId), (list) => list.length === 2 && list.every((match) => match.endedAt !== undefined), "the night to be detected");
    expect(matches.every((match) => match.runId === offlineRunId(1))).toBe(true);
    const moduleOf = await server.run(Effect.flatMap(ReadModels, (models) => models.getSession(sessionId)));
    expect(moduleOf?.moduleId).toBe("smash");
    expect(existsSync(path)).toBe(true);
  });
});

describe("the settings (D47)", () => {
  const env = {
    AUTH_SECRET: "a".repeat(32), DATABASE_URL: "postgres://x", BASE_URL: "http://site",
    S3_ENDPOINT: "http://s3", S3_REGION: "r", S3_BUCKET: "b", S3_ACCESS_KEY: "k", S3_SECRET_KEY: "s",
  };
  const relay = { LIVE_BACKEND: "relay", RELAY_PUBLIC_URL: "https://relay.example.com", RELAY_SECRET: "r".repeat(32) };

  it("everything is off unless switched on", () => {
    expect(readConfig(env).detection).toEqual({ programs: {}, offline: false, live: false });
  });

  it("reads the programs, both passes, the decoder and the game of a night", () => {
    const config = readConfig({
      ...env, ...relay,
      DETECTORS: "smash=/opt/smash-detect, factorio=/opt/factorio-detect",
      DETECTION_OFFLINE: "on", DETECTION_LIVE: "on", NIGHT_MODULE: "smash",
      DETECTION_DECODER: "docker run --rm -i decoder",
    }).detection;
    expect(config).toEqual({
      programs: { smash: "/opt/smash-detect", factorio: "/opt/factorio-detect" },
      offline: true, live: true, nightModule: "smash", decoder: ["docker", "run", "--rm", "-i", "decoder"],
    });
  });

  it("refuses what it cannot use", () => {
    expect(() => readConfig({ ...env, DETECTORS: "smash" })).toThrow(/DETECTORS must be/);
    expect(() => readConfig({ ...env, DETECTION_OFFLINE: "yes" })).toThrow(/DETECTION_OFFLINE must be on or off/);
    // The live pass reads the feed from the relay.
    expect(() => readConfig({ ...env, DETECTION_LIVE: "on" })).toThrow(/DETECTION_LIVE needs LIVE_BACKEND=relay/);
  });
});
