/**
 * Assembles ended sessions inside the server process, one at a time, each in
 * a background fiber. `start` returns at once; the outcome is recorded later
 * with `SessionCommands.assemble`.
 *
 * For one session:
 *   1. measure every recorded file with ffprobe, through a link into the bucket;
 *   2. place each on the session's timeline (`plan.ts`);
 *   3. encode a preview for every game picture and camera into a temporary
 *      directory and upload it (`media.ts`);
 *   4. record `SessionAssembled`.
 *
 * Every step can be done twice without harm: previews are written to the
 * same keys, and the command carries the same idempotency key. So a session
 * whose assembly died with the process is simply started again by
 * `resumeUnfinished`.
 *
 * The decisions are in `plan.ts`; this file only fetches, runs and records.
 */
import { Id } from "@smash-clips/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactLinks } from "../clipper/ClipperFfmpeg.ts";
import { MediaToolError } from "../seed/ffmpeg.ts";
import { SessionCommands } from "../services/Commands.ts";
import { MediaStore, mediaKeys } from "../services/MediaStore.ts";
import { ReadModels, type RecordedTrack } from "../services/ReadModels.ts";
import { SessionAssembly } from "../services/SessionAssembly.ts";
import { ffmpegMediaTools, type MediaTools } from "./media.ts";
import {
  assemblyIdempotencyKey,
  isUsable,
  mixFor,
  placeTrack,
  referenceTrackOf,
  sessionDuration,
  toAssembledTrack,
  type PlacedTrack,
} from "./plan.ts";

/** How one call to assemble a session ended. */
export type AssemblyOutcome =
  /** `SessionAssembled` was recorded (or had been, by an earlier run with the same key). */
  | "assembled"
  /** The session was not waiting for assembly: not found, still recording, or already ready. */
  | "skipped"
  /** Nothing was recorded; the session is still "assembling" and a later resume will try again. */
  | "failed";

export interface SessionAssemblyInProcessOptions {
  /** Where temporary files go. Default: the system's temporary directory. */
  readonly tempRoot?: string;
  /** The ffmpeg and ffprobe work. Default: the real programs. Tests replace it to check the bookkeeping alone. */
  readonly tools?: MediaTools;
  /**
   * How many times a file is measured, or a preview encoded, before the
   * track is given up on. A track that is left out stays left out for good,
   * so one passing storage hiccup should not be enough. Default 2.
   */
  readonly attempts?: number;
  /** The pause between those attempts. Default 5 seconds. */
  readonly retryDelay?: Duration.Input;
  /**
   * How long the links ffmpeg reads through stay valid. An encode of a whole
   * night can run for hours and ffmpeg may reconnect during it, so the
   * store's default of one hour is too short. Default 24 hours.
   */
  readonly linkSeconds?: number;
  /** Called when a session's turn is over, however it ended (but not when the server is shutting down). For tests and logs. */
  readonly onFinished?: (sessionId: Id, outcome: AssemblyOutcome) => void;
}

/** A reason the whole session could not be assembled, already safe to log. */
class CannotAssemble extends Schema.TaggedError<CannotAssemble>()("CannotAssemble", { reason: Schema.String }) {}

/** An error's text for the log, without the signatures of any links in it. */
const describe = (error: unknown): string =>
  redactLinks(
    typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error),
  );

export const makeSessionAssemblyInProcess = (
  options: SessionAssemblyInProcessOptions = {},
): Layer.Layer<SessionAssembly, never, ReadModels | MediaStore | SessionCommands> =>
  Layer.effect(
    SessionAssembly,
    Effect.gen(function* () {
      const readModels = yield* ReadModels;
      const media = yield* MediaStore;
      const commands = yield* SessionCommands;
      // Assemblies belong to the layer, not to whoever started them: they
      // outlive the request, and stop when the server shuts down.
      const scope = yield* Effect.scope;
      // Encoding uses every core, so two sessions at once would only make
      // both slower. The rest wait their turn.
      const turn = yield* Semaphore.make(1);
      /** Sessions that are waiting or being assembled, so a second `start` adds nothing. */
      const inProgress = new Set<string>();
      const tempRoot = options.tempRoot ?? tmpdir();
      const tools = options.tools ?? ffmpegMediaTools;
      const attempts = Math.max(1, options.attempts ?? 2);
      const retryDelay = options.retryDelay ?? Duration.seconds(5);
      const linkSeconds = options.linkSeconds ?? 24 * 60 * 60;

      const linkTo = (key: string) => media.urlFor(key, { expiresInSeconds: linkSeconds });

      /** Runs `effect` again after a pause if it fails, up to `attempts` times in all. */
      const persistently = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
        Effect.gen(function* () {
          for (let attempt = 1; ; attempt++) {
            const exit = yield* Effect.exit(effect);
            if (Exit.isSuccess(exit)) return exit.value;
            if (attempt >= attempts) return yield* Effect.failCause(exit.cause);
            yield* Effect.sleep(retryDelay);
          }
        });

      /** What the track's file holds, read through a link. Fails for a file that is missing, unreadable or empty. */
      const measure = (recorded: RecordedTrack) =>
        persistently(
          Effect.gen(function* () {
            const info = yield* tools.probe(yield* linkTo(recorded.file));
            if (!isUsable(info)) {
              return yield* new MediaToolError({ tool: "ffprobe", message: "the file has no picture, no sound, or no length" });
            }
            return info;
          }),
        );

      /**
       * Encodes one track's preview into `directory`, uploads it and returns
       * its key. Links are made here, just before they are used: they expire,
       * and the track may have waited hours behind the encodes before it.
       */
      const makePreview = (
        sessionId: Id,
        track: PlacedTrack,
        all: ReadonlyArray<PlacedTrack>,
        directory: string,
      ) =>
        Effect.gen(function* () {
          const video = track.info.video!;
          const key = mediaKeys.preview(sessionId, track.recorded.trackId);
          const output = join(directory, `${track.recorded.trackId}.mp4`);
          const encode = Effect.gen(function* () {
            const source = yield* linkTo(track.recorded.file);
            if (track.previewKind === "camera") {
              return yield* tools.cameraPreview({ source, width: video.width, height: video.height, output });
            }
            const byId = new Map(all.map((other) => [other.recorded.trackId, other]));
            const mix = mixFor(track, all);
            const audio: Array<{ source: string; offset: number }> = [];
            for (const part of mix) {
              if (part.own) continue;
              audio.push({ source: yield* linkTo(byId.get(part.trackId)!.recorded.file), offset: part.offset });
            }
            return yield* tools.gamePreview({
              source,
              width: video.width,
              height: video.height,
              duration: track.info.duration,
              ownAudio: mix.some((part) => part.own),
              audio,
              output,
            });
          });
          return yield* persistently(encode).pipe(
            // A preview that cannot be encoded costs the session that one
            // track. A preview that cannot be saved means storage is in
            // trouble, and that fails the whole assembly so it is tried again.
            Effect.matchEffect({
              onFailure: (error) =>
                Effect.as(
                  Effect.logWarning(`track ${track.recorded.trackId} left out: its preview could not be made: ${describe(error)}`),
                  undefined,
                ),
              onSuccess: () => Effect.as(media.putFile(key, output, { contentType: "video/mp4" }), key),
            }),
            // Each preview's temporary file goes as soon as it is uploaded,
            // so a long night never has more than one on disk.
            Effect.ensuring(Effect.promise(() => rm(output, { force: true }))),
          );
        });

      const assemble = (sessionId: Id): Effect.Effect<AssemblyOutcome, unknown> =>
        Effect.gen(function* () {
          // `start` is called right after the session is ended; let the read side see that.
          yield* readModels.caughtUp;
          const session = yield* readModels.getSession(sessionId);
          if (session === undefined || session.status !== "assembling") return "skipped" as const;

          const placed: Array<PlacedTrack> = [];
          const seen = new Set<string>();
          for (const recorded of session.recordedTracks) {
            // Two recordings under one id would overwrite each other's preview.
            if (seen.has(recorded.trackId)) continue;
            seen.add(recorded.trackId);
            const measured = yield* Effect.result(measure(recorded));
            if (measured._tag === "Failure") {
              yield* Effect.logWarning(
                `track ${recorded.trackId} left out: ${recorded.file} could not be read: ${describe(measured.failure)}`,
              );
              continue;
            }
            placed.push(placeTrack(session.startedAt, { recorded, info: measured.success }));
          }
          if (placed.length === 0) {
            return yield* new CannotAssemble({
              reason: `none of the session's ${session.recordedTracks.length} recordings could be read`,
            });
          }

          const previews = new Map<string, string>();
          const dropped = new Set<string>();
          yield* Effect.acquireUseRelease(
            Effect.promise(() => mkdtemp(join(tempRoot, "assembly-"))),
            (directory) =>
              Effect.gen(function* () {
                for (const track of placed) {
                  if (track.previewKind === "none") continue;
                  const key = yield* makePreview(sessionId, track, placed, directory);
                  if (key === undefined) dropped.add(track.recorded.trackId);
                  else previews.set(track.recorded.trackId, key);
                }
              }),
            // Whatever happened, the temporary files go.
            (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
          );

          const kept = placed.filter((track) => !dropped.has(track.recorded.trackId));
          const referenceTrackId = referenceTrackOf(kept);
          if (referenceTrackId === undefined) {
            return yield* new CannotAssemble({ reason: "no preview could be made for any of the session's recordings" });
          }

          yield* commands
            .assemble(
              sessionId,
              {
                duration: sessionDuration(kept),
                referenceTrackId,
                tracks: kept.map((track) => toAssembledTrack(track, previews.get(track.recorded.trackId))),
              },
              { cause: { _tag: "System" }, idempotencyKey: assemblyIdempotencyKey(sessionId) },
            )
            .pipe(
              // If the session was deleted while it was being assembled,
              // nothing will ever point at the previews just uploaded.
              Effect.tapError(() =>
                Effect.ignore(
                  Effect.gen(function* () {
                    if ((yield* readModels.getSession(sessionId)) !== undefined) return;
                    for (const key of previews.values()) yield* media.deletePrefix(key);
                  }),
                ),
              ),
            );
          // Wait for the read side to show the session as ready before its
          // turn ends, so a `start` arriving now does not encode it all again.
          yield* readModels.caughtUp;
          return "assembled" as const;
        });

      /** One session's whole turn. Never fails: a failure is logged and the session stays "assembling". */
      const job = (sessionId: Id) =>
        assemble(sessionId).pipe(
          Semaphore.withPermit(turn),
          Effect.catchCause((cause) =>
            Effect.as(
              Effect.logError(
                "session assembly failed; it will be tried again when the server next starts",
                // Our own failure is one readable line; anything else is logged whole.
                cause.reasons.length === 1 && cause.reasons[0]!._tag === "Fail" && cause.reasons[0]!.error instanceof CannotAssemble
                  ? cause.reasons[0]!.error.reason
                  : cause,
              ),
              "failed" as const,
            ),
          ),
          Effect.tap((outcome) =>
            Effect.sync(() => {
              inProgress.delete(sessionId);
              options.onFinished?.(sessionId, outcome);
            }),
          ),
          // Interrupted (the server is shutting down): forget it without reporting.
          Effect.ensuring(Effect.sync(() => void inProgress.delete(sessionId))),
          Effect.annotateLogs({ sessionId }),
        );

      const start = (sessionId: Id) =>
        Effect.suspend(() => {
          // The contract takes any string, but only a real id names a session.
          if (!Schema.is(Id)(sessionId)) {
            return Effect.logError(`cannot assemble a session with the malformed id ${JSON.stringify(sessionId)}`);
          }
          if (inProgress.has(sessionId)) return Effect.void;
          inProgress.add(sessionId);
          return Effect.asVoid(Effect.forkIn(job(sessionId), scope));
        });

      return {
        start,
        // After a crash or a restart, sessions whose assembly died with the
        // process are still "assembling". Start them again, oldest first.
        resumeUnfinished: readModels.listSessionsWithStatus("assembling").pipe(
          Effect.flatMap((sessions) => Effect.forEach(sessions, (session) => start(session.id), { discard: true })),
          Effect.catchCause((cause) => Effect.logError("could not look for unassembled sessions", cause)),
        ),
      };
    }),
  );

/** `SessionAssembly` in this process, with real ffmpeg. */
export const SessionAssemblyInProcess = makeSessionAssemblyInProcess();
