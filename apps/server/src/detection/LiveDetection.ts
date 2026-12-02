/**
 * The live pass (DECISIONS.md D47): while a night is on, its game feed is
 * watched by its game's detector, and what it sees goes to
 * `Detection.observe` as run `live`, so games become matches during the
 * night. Off unless `DETECTION_LIVE=on`, and only with the relay.
 *
 * Who does what:
 *
 * - **The relay** sends a copy of the feed's picture and sound to two local
 *   ports (`relayReaderPath`), asking the publisher for a keyframe every
 *   second. It knows nothing of detectors.
 * - **A decoder** (`packages/vision/live/decode.py`, GStreamer) listens on
 *   those ports, decodes the sound continuously and only the keyframes of
 *   the picture, and writes them to its standard output, timed on the
 *   relay's clock (it runs on the same machine).
 * - **The detector program** (the module's, e.g. `smash-detect live`) reads
 *   that on its standard input and prints observations as it becomes sure
 *   of them.
 * - **This loop**, in the API, starts the two as child processes, pipes one
 *   into the other, hands the observations to `Detection.observe` in this
 *   same process, and starts them again when they stop. A crash in either
 *   is a child process ending: the relay, its recorder and the call never
 *   notice, and nothing here stops but that run.
 *
 * It looks every few seconds rather than following callbacks, so that it
 * needs nothing remembered: after an API restart, a relay restart, a
 * detector crash or a lost callback, the next look sees the nights being
 * recorded (the read side), the tracks live in each room (`GET` the room)
 * and the detectors running, and puts right whatever differs. A night is
 * watched when it is being recorded, its game has a detector installed
 * here, and a game picture is live; the first game picture published is
 * the one watched, with its feed's sound when its publisher sends it.
 */
import type { Id, Observation, RelayReader } from "@smash-clips/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { Detection } from "../services/Detection.ts";
import { Modules } from "../services/Modules.ts";
import { ReadModels, type SessionRecord } from "../services/ReadModels.ts";
import { Relay } from "../services/Relay.ts";
import { failuresAfter, liveFeedKey, liveFeedOf, liveOffsetSeconds, readerPorts, restartDelayMs, type LiveFeed } from "./live.ts";
import { detectorFor, isRecorded, runDetectorProgram, type Detector } from "./program.ts";

export interface LiveDetectionOptions {
  /** Each module's detector program (`DETECTORS`). */
  readonly programs: Readonly<Record<string, string>>;
  /** The decoder's command; its arguments are added after it. */
  readonly decoder: ReadonlyArray<string>;
  /** How often the nights are looked at. Default 5 s. */
  readonly pollSeconds?: number;
  /** The first local port for readers (`DETECTION_PORTS`). Default 47800: the recorder's start at 47000. */
  readonly basePort?: number;
}

/** What one night's watching is doing. */
interface Watch {
  readonly sessionId: Id;
  readonly slot: number;
  key: string | undefined;
  fiber: Fiber.Fiber<void, unknown> | undefined;
  /** Ends the run gently: the decoder is stopped and the detector reads to the end of what it was given. */
  stop: (() => void) | undefined;
  startedAt: number;
  failures: number;
  notBefore: number;
  /** The children of the run at work, for the log. */
  pids: { decoder?: number; detector?: number };
}

const decoderArgs = (feed: LiveFeed, picture: RelayReader, sound: RelayReader | undefined, size: { width: number; height: number }) => [
  "--video-port", String(picture.port), "--video-pt", String(picture.payloadType),
  ...(sound === undefined ? [] : ["--audio-port", String(sound.port), "--audio-pt", String(sound.payloadType)]),
  // The feed's own timeline starts when its picture track was published, on the relay's clock.
  "--zero", String(feed.picture.startedAtMs / 1000),
  "--width", String(size.width), "--height", String(size.height),
];

export const liveDetection = (options: LiveDetectionOptions): Layer.Layer<never, never, ReadModels | Relay | Modules | Detection> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const readModels = yield* ReadModels;
      const relay = yield* Relay;
      const modules = yield* Modules;
      const detection = yield* Detection;
      const scope = yield* Effect.scope;
      const pollSeconds = options.pollSeconds ?? 5;
      const basePort = options.basePort ?? 47800;
      const watches = new Map<Id, Watch>();

      const freeSlot = () => {
        const used = new Set([...watches.values()].map((watch) => watch.slot));
        let slot = 0;
        while (used.has(slot)) slot++;
        return slot;
      };

      /** One run: readers, decoder, detector, until the feed ends, the run is stopped, or something dies. */
      const run = (watch: Watch, session: SessionRecord, feed: LiveFeed, detector: Detector) =>
        Effect.gen(function* () {
          const ports = readerPorts(basePort, watch.slot);
          const picture = yield* relay.setReader(session.id, feed.picture.id, { port: ports.picture, keyframeEveryMs: 1000 });
          if (picture === undefined) return yield* Effect.fail(new Error("the game picture is no longer live"));
          const sound = feed.sound === undefined ? undefined : yield* relay.setReader(session.id, feed.sound.id, { port: ports.sound });
          const offsetSeconds = liveOffsetSeconds(session.startedAt, feed.picture);
          const size = detector.description.livePicture;
          const [command, ...prefix] = options.decoder;

          const decoder = yield* Effect.acquireRelease(
            Effect.sync(() => spawn(command!, [...prefix, ...decoderArgs(feed, picture, sound, size)], { stdio: ["ignore", "pipe", "pipe"] })),
            (child) => stopChild(child),
          );
          watch.pids.decoder = decoder.pid;
          decoder.on("error", (error) => void Effect.runFork(Effect.logWarning(`live detection: the decoder could not run: ${error.message}`)));
          createInterface({ input: decoder.stderr! }).on("line", (line) => void Effect.runFork(Effect.logInfo(`live detection ${session.id}: ${line}`)));
          let stopAsked = false;
          const decoderEnded = new Promise<number | null>((resolve) => decoder.once("close", (code) => resolve(code)));
          watch.stop = () => {
            stopAsked = true;
            if (decoder.exitCode === null && decoder.signalCode === null) decoder.kill("SIGTERM");
          };

          let sent = 0;
          yield* Effect.logInfo(
            `live detection ${session.id}: watching "${feed.picture.label}" (${feed.picture.id})${feed.sound === undefined ? " without sound" : " with its sound"}; ` +
              `decoder ${decoder.pid}, ports ${ports.picture}${sound === undefined ? "" : ` and ${ports.sound}`}, offset ${offsetSeconds.toFixed(3)} s`,
          );
          const result = yield* runDetectorProgram({
            command: detector.program,
            args: detector.description.liveArgs({ picturesPerSecond: size.perSecond }),
            stdin: "pipe",
            batch: 50,
            flushAfterMs: 250,
            onStart: (child: ChildProcess) => {
              watch.pids.detector = child.pid;
              // A detector that dies leaves the decoder writing into nothing: that is not an error here.
              child.stdin!.on("error", () => {});
              decoder.stdout!.pipe(child.stdin!);
            },
            onLog: (line) => {
              if (!line.startsWith("alive")) void Effect.runFork(Effect.logInfo(`live detection ${session.id}: detector: ${line}`));
            },
            onObservations: (batch: ReadonlyArray<Observation>) => {
              const wanted = batch.filter((each) => isRecorded(detector.description, each));
              if (wanted.length === 0) return Effect.void;
              return detection
                .observe({ sessionId: session.id, feedId: feed.picture.id, runId: "live", moduleId: detector.moduleId, offsetSeconds, observations: wanted })
                .pipe(
                  Effect.tap(() => Effect.sync(() => (sent += wanted.length))),
                  // A night whose live run was replaced, or that is gone: nothing to do with what is seen.
                  Effect.catchCause((cause) => Effect.logWarning(`live detection ${session.id}: observations not taken`, cause)),
                );
            },
          });
          yield* Effect.logInfo(`live detection ${session.id}: the detector finished: ${result.observations} observations, ${sent} sent`);
          // The detector reads to the end of its input, so a decoder that died looks like an end: it is not one.
          const code = yield* Effect.promise(() => decoderEnded);
          if (!stopAsked && code !== 0) return yield* Effect.fail(new Error(`the decoder stopped with exit code ${code}`));
        }).pipe(
          Effect.scoped,
          Effect.ensuring(
            Effect.gen(function* () {
              watch.stop = undefined;
              watch.pids = {};
              yield* relay.removeReader(session.id, feed.picture.id).pipe(Effect.ignore);
              if (feed.sound !== undefined) yield* relay.removeReader(session.id, feed.sound.id).pipe(Effect.ignore);
            }),
          ),
        );

      const start = (watch: Watch, session: SessionRecord, feed: LiveFeed, detector: Detector) =>
        Effect.gen(function* () {
          watch.key = liveFeedKey(feed);
          watch.startedAt = Date.now();
          const fiber = yield* run(watch, session, feed, detector).pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                const ranMs = Date.now() - watch.startedAt;
                watch.fiber = undefined;
                if (Exit.isSuccess(exit) || Exit.hasInterrupts(exit)) {
                  watch.failures = 0;
                  watch.notBefore = Date.now();
                  return;
                }
                watch.failures = failuresAfter(watch.failures, ranMs);
                watch.notBefore = Date.now() + restartDelayMs(watch.failures);
                yield* Effect.logWarning(
                  `live detection ${session.id}: the run stopped after ${Math.round(ranMs / 1000)} s; starting again in ${restartDelayMs(watch.failures) / 1000} s`,
                  exit.cause,
                );
              }),
            ),
            Effect.forkIn(scope),
          );
          watch.fiber = fiber;
        });

      /** Ends a run gently, and for good after twenty seconds. */
      const stopWatch = (watch: Watch, why: string) =>
        Effect.gen(function* () {
          const fiber = watch.fiber;
          if (fiber === undefined) return;
          yield* Effect.logInfo(`live detection ${watch.sessionId}: stopping (${why})`);
          watch.stop?.();
          const ended = yield* Fiber.await(fiber).pipe(Effect.timeout(Duration.seconds(20)), Effect.option);
          if (ended._tag === "None") yield* Fiber.interrupt(fiber);
          watch.key = undefined;
        });

      const look = Effect.gen(function* () {
        const recording = yield* readModels.listSessionsWithStatus("recording");
        const seen = new Set<Id>();
        for (const session of recording) {
          const detector = detectorFor(modules.all, options.programs, session.moduleId);
          if (detector === undefined) continue;
          seen.add(session.id);
          const room = yield* relay.room(session.id).pipe(Effect.option);
          // The relay did not answer: leave things as they are until it does.
          if (room._tag === "None") continue;
          const feed = room.value === undefined ? undefined : liveFeedOf(room.value.tracks);
          const key = liveFeedKey(feed);
          let watch = watches.get(session.id);
          if (watch === undefined) {
            watch = { sessionId: session.id, slot: freeSlot(), key: undefined, fiber: undefined, stop: undefined, startedAt: 0, failures: 0, notBefore: 0, pids: {} };
            watches.set(session.id, watch);
          }
          if (watch.fiber !== undefined && watch.key !== key) yield* stopWatch(watch, key === undefined ? "the game feed ended" : "the game feed changed");
          if (watch.fiber === undefined && feed !== undefined && Date.now() >= watch.notBefore) yield* start(watch, session, feed, detector);
        }
        // Nights no longer being recorded.
        for (const [sessionId, watch] of watches) {
          if (seen.has(sessionId)) continue;
          yield* stopWatch(watch, "the night is over");
          if (watch.fiber === undefined) watches.delete(sessionId);
        }
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("live detection: could not look at the nights", cause)));

      yield* Effect.logInfo(`live detection: on, for ${Object.keys(options.programs).join(", ") || "no game (DETECTORS is empty)"}`);
      yield* Effect.forkIn(
        Effect.gen(function* () {
          for (;;) {
            yield* look;
            yield* Effect.sleep(Duration.seconds(pollSeconds));
          }
        }),
        scope,
      );
      // At shutdown every run is stopped with the server's scope: its children are killed.
      yield* Scope.addFinalizer(scope, Effect.logInfo("live detection: stopping"));
    }),
  );

/** Asks a child to stop and waits for it, killing it after five seconds. */
const stopChild = (child: ChildProcess) =>
  Effect.promise(
    () =>
      new Promise<void>((done) => {
        if (child.exitCode !== null || child.signalCode !== null) return done();
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
        child.once("close", () => {
          clearTimeout(timer);
          done();
        });
        child.kill("SIGTERM");
      }),
  );
