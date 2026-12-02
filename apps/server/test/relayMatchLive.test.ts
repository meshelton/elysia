/**
 * Making a match watchable while its night is still going: the match
 * workflow's second source, the relay's live pieces (docs/DECISIONS.md D39,
 * D43).
 *
 * The event log, the commands, the projections and the workflow engine are
 * on a test Postgres; the bucket is a local directory holding generated
 * pieces in the contract's layout; ffmpeg is the real one.
 */
import { frame, probe, sameColour, samples, timelineColours, toneLevel } from "@smash-clips/clipper/testing";
import { newId, relayRunAt, type Id, type RelaySource, type RelayTrackFacts } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ClipCommandsDirect, MatchCommandsDirect, SessionCommandsDirect } from "../src/domain/index.ts";
import { EventStoreMigrations, EventStorePostgres } from "../src/eventstore/index.ts";
import { matchWatchable } from "../src/matches/MatchWatchableWorkflow.ts";
import { readModelsPostgres } from "../src/projections/index.ts";
import { LIVE_CUT_FRAME } from "../src/relay/livePieces.ts";
import { matchView } from "../src/http/views.ts";
import { MatchCommands, SessionCommands } from "../src/services/Commands.ts";
import { ReadModels } from "../src/services/ReadModels.ts";
import { Highlights } from "../src/services/Highlights.ts";
import { MediaStore, mediaKeys } from "../src/services/MediaStore.ts";
import { makeMediaStoreLocal } from "../src/testing/MediaStoreLocal.ts";
import { freshDatabase } from "../src/testing/postgres.ts";
import { makeRelayAudio, makeRelayVideo, writeLivePart, writeLiveTrack } from "../src/testing/relayMedia.ts";
import { everythingStored, testPostgres } from "../src/testing/workflows.ts";
import { workflowEngine } from "../src/workflows/engine.ts";
import { matchEndedTrigger } from "../src/workflows/installed.ts";
import { workflowTriggers } from "../src/workflows/triggers.ts";

vi.setConfig({ testTimeout: 60_000 });

/** The night began an hour ago, on the relay's clock, in whole seconds as the generated pieces need. */
const NIGHT = Math.floor(Date.now() / 1000) - 3600;
const GAME = { width: 320, height: 180 };
const system = { cause: { _tag: "System" as const } };

const root = mkdtempSync(join(tmpdir(), "relay-match-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const media = (name: string) => join(root, name);

beforeAll(async () => {
  await Promise.all([
    makeRelayVideo(media("game.mp4"), { ...GAME, colours: timelineColours, unixSeconds: NIGHT }),
    makeRelayAudio(media("mic.mp4"), { hz: 880, seconds: 6, unixSeconds: NIGHT }),
  ]);
}, 120_000);

const facts = (room: Id, source: RelaySource): RelayTrackFacts => ({
  id: newId(),
  room,
  peerId: "u-mel",
  ownerUserId: "u-mel",
  ownerName: "Mel",
  source,
  origin: "device",
  label: "Mel",
  startedAtMs: NIGHT * 1000,
  codec: source === "game" ? { mimeType: "video/H264", clockRate: 90000 } : { mimeType: "audio/opus", clockRate: 48000, channels: 2 },
  simulcastLayers: 1,
  run: relayRunAt(NIGHT * 1000),
});

const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of servers.splice(0)) await stop();
});

/** A server with the match workflow and its trigger, over a fresh database and bucket. */
const startServer = (options: { readonly livePieces: boolean }) => {
  const directory = mkdtempSync(join(root, "world-"));
  const bucket = join(directory, "bucket");
  const tempRoot = join(directory, "tmp");
  mkdirSync(bucket);
  mkdirSync(tempRoot);
  const databaseUrl = freshDatabase().url;
  const layer = workflowTriggers([matchEndedTrigger], { pollInterval: "20 millis" }).pipe(
    Layer.provideMerge(matchWatchable({ livePieces: options.livePieces, waitSeconds: 0.05, tempRoot })),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(MediaStore, makeMediaStoreLocal(bucket)),
        Layer.succeed(Highlights, { forSession: () => Effect.succeed([]) }),
      ),
    ),
    Layer.provideMerge(workflowEngine({ pollInterval: "100 millis", shutdownGrace: "50 millis" })),
    Layer.provideMerge(Layer.mergeAll(SessionCommandsDirect, ClipCommandsDirect, MatchCommandsDirect)),
    Layer.provideMerge(readModelsPostgres({ pollInterval: "20 millis" })),
    Layer.provideMerge(EventStorePostgres),
    Layer.provideMerge(EventStoreMigrations),
    Layer.provideMerge(testPostgres(databaseUrl, { maxConnections: 6 })),
  );
  const runtime = ManagedRuntime.make(layer);
  servers.push(() => runtime.dispose());
  return { run: runtime.runPromise, bucket, databaseUrl };
};
type Server = ReturnType<typeof startServer>;

/** A night being recorded since `NIGHT`, with a match from 2.5 s to 5.5 s that has just ended. */
const nightWithMatch = async (server: Server) => {
  const sessionId = newId();
  const matchId = newId();
  await server.run(
    Effect.gen(function* () {
      const sessions = yield* SessionCommands;
      const matches = yield* MatchCommands;
      yield* sessions.start({ sessionId, title: "Friday", startedAt: new Date(NIGHT * 1000) }, system);
      yield* matches.start({ matchId, sessionId, startedAt: 2.5 }, system);
      yield* matches.end(matchId, { endedAt: 5.5 }, system);
    }),
  );
  return { sessionId, matchId, key: mediaKeys.liveMatch(sessionId, matchId) };
};

const eventually = async (good: () => boolean | Promise<boolean>, what: string, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!(await good())) {
    if (Date.now() > deadline) throw new Error(`still waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

describe("a match during a night on the relay", () => {
  it("is cut from the live pieces minutes after it ends, while the session is still being recorded", async () => {
    const server = startServer({ livePieces: true });
    const sessionId = newId();
    // The relay has been recording the game and a microphone since the night began.
    const game = facts(sessionId, "game");
    const mic = facts(sessionId, "mic");
    writeLiveTrack(server.bucket, game, writeLivePart(server.bucket, { room: sessionId, trackId: game.id, part: 1, file: media("game.mp4"), unixSeconds: NIGHT }));
    writeLiveTrack(server.bucket, mic, writeLivePart(server.bucket, { room: sessionId, trackId: mic.id, part: 1, file: media("mic.mp4"), unixSeconds: NIGHT }));

    const matchId = newId();
    await server.run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const matches = yield* MatchCommands;
        yield* sessions.start({ sessionId, title: "Friday", startedAt: new Date(NIGHT * 1000) }, system);
        yield* matches.start({ matchId, sessionId, startedAt: 2.5 }, system);
        yield* matches.end(matchId, { endedAt: 5.5 }, system);
      }),
    );
    const output = join(server.bucket, mediaKeys.liveMatch(sessionId, matchId));
    await eventually(() => existsSync(output), "the match to be cut");

    // The match's three seconds, from where it began: the game's third colour, then on through the fifth.
    const probed = await probe(output);
    expect(probed.duration).toBeCloseTo(3, 1);
    const centre = async (frameNumber: number) => (await frame(output, frameNumber, LIVE_CUT_FRAME)).at(640, 360);
    expect(sameColour(await centre(1), timelineColours[2]!)).toBe(true);
    expect(sameColour(await centre(17), timelineColours[3]!)).toBe(true);
    expect(sameColour(await centre(88), timelineColours[5]!)).toBe(true);
    expect(toneLevel(await samples(output), 880, 0.2, 2.8)).toBeGreaterThan(0.07);

    // The cut is a fact the site reads: the match carries it, and its view a link to it.
    const recorded = await server.run(
      Effect.gen(function* () {
        const readModels = yield* ReadModels;
        for (let tries = 0; tries < 100; tries++) {
          yield* readModels.caughtUp;
          const match = yield* readModels.getMatch(matchId);
          if (match?.cut) return match;
          yield* Effect.sleep("20 millis");
        }
        return yield* readModels.getMatch(matchId);
      }),
    );
    expect(recorded?.cut).toEqual({ file: mediaKeys.liveMatch(sessionId, matchId), from: 2.5, to: 5.5 });
    const view = await Effect.runPromise(matchView(recorded!, (key) => Effect.succeed(`https://bucket.example/${key}?signed`)));
    expect(view.cut).toEqual({ url: `https://bucket.example/${mediaKeys.liveMatch(sessionId, matchId)}?signed`, from: 2.5, to: 5.5 });
    const session = await server.run(Effect.flatMap(ReadModels, (readModels) => readModels.getSession(sessionId)));
    expect(session?.matches.map((match) => match.cut?.file)).toEqual([mediaKeys.liveMatch(sessionId, matchId)]);

    // What the run stored is a key and track ids: no path into the bucket, which is what a link is here.
    const stored = await everythingStored(server.databaseUrl);
    expect(stored).toContain(mediaKeys.liveMatch(sessionId, matchId));
    expect(stored).not.toContain(server.bucket);
    // The cut is made once, and the run goes on waiting for the assembled session.
    expect(stored).toContain("encode-live");
    rmSync(output);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(existsSync(output)).toBe(false);
  });

  it("makes no file when the night has no game picture, and none at all when the relay is not recording", async () => {
    const withPieces = startServer({ livePieces: true });
    const soundOnly = await nightWithMatch(withPieces);
    const mic = facts(soundOnly.sessionId, "mic");
    writeLiveTrack(withPieces.bucket, mic, writeLivePart(withPieces.bucket, { room: soundOnly.sessionId, trackId: mic.id, part: 1, file: media("mic.mp4"), unixSeconds: NIGHT }));
    // The step that would cut ran, and found nothing to cut.
    await eventually(async () => (await everythingStored(withPieces.databaseUrl)).includes("encode-live"), "the match to be looked at");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(existsSync(join(withPieces.bucket, soundOnly.key))).toBe(false);
    // And nothing is said of a cut that was not made.
    const uncut = await withPieces.run(Effect.flatMap(ReadModels, (readModels) => Effect.andThen(readModels.caughtUp, readModels.getMatch(soundOnly.matchId))));
    expect(uncut?.cut).toBeUndefined();

    // With LiveKit recording, the pieces are never looked at: the run only waits for the session.
    const without = startServer({ livePieces: false });
    const night = await nightWithMatch(without);
    const game = facts(night.sessionId, "game");
    writeLiveTrack(without.bucket, game, writeLivePart(without.bucket, { room: night.sessionId, trackId: game.id, part: 1, file: media("game.mp4"), unixSeconds: NIGHT }));
    await eventually(async () => (await everythingStored(without.databaseUrl)).includes("source/3"), "the run to have looked a few times");
    expect(await everythingStored(without.databaseUrl)).not.toContain("encode-live");
    expect(existsSync(join(without.bucket, night.key))).toBe(false);
  });
});
