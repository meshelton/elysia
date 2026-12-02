/**
 * Finishing a night, as a durable workflow (DECISIONS.md D39): wait for its
 * last recording, then assemble it, or delete it if it recorded nothing.
 *
 * One session is one run, and the run's key is the session's id.
 * `SessionAssembly.start` only starts the run (starting it twice is the same
 * run) and the engine carries it through its steps. After a crash or a
 * restart it goes on from the last step that finished: tracks already
 * measured are not measured again, previews already uploaded are not
 * encoded again.
 *
 * The steps:
 *
 *   look/<n>, wait/<n>     look at the session, and wait before looking
 *                          again (`finish.ts` decides which; D27's rules)
 *   delete-empty           a night that recorded nothing is deleted
 *   tracks                 the recordings to assemble, fixed for this run
 *   measure/<track id>     ffprobe one recording, through a link
 *   preview/<track id>     encode one preview and upload it
 *   record                 `SessionCommands.assemble`
 *
 * Each track's work is its own step, so a failure is that track's:
 *
 * - A recording that cannot be read, or whose preview cannot be encoded
 *   (after `attempts` tries), is left out of the session, as before.
 * - A preview that cannot be saved means storage is in trouble. That step
 *   fails, the run is parked, and continuing it (`workflows/runs.ts`) tries
 *   that one track again. Everything before it is kept.
 * - No readable recording at all, no preview at all, or recordings in the
 *   bucket that were never reported: the run is parked with the reason. The
 *   answers that led there are stored, so continuing it would only fail
 *   again; restarting it starts the night's assembly from the top.
 *
 * Every step can be done twice without harm: previews are written to the
 * same keys, and the command carries the same idempotency key. The decisions
 * are in `plan.ts` and `finish.ts`; this file only fetches, runs and records.
 */
import { redactLinks } from "@smash-clips/clipper";
import { Id, newId, relayKeys, TrackKind, type LiveBackend } from "@smash-clips/core";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as DurableClock from "effect/workflow/DurableClock";
import * as Workflow from "effect/workflow/Workflow";
import { WorkflowEngine, WorkflowInstance } from "effect/workflow/WorkflowEngine";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readObject } from "../relay/liveCut.ts";
import { roomClosedReported } from "../relay/night.ts";
import { MediaToolError, type MediaInfo } from "../seed/ffmpeg.ts";
import { SessionCommands, type SessionCommandsShape } from "../services/Commands.ts";
import { LiveKit, type LiveKitShape } from "../services/LiveKit.ts";
import { MediaStore, mediaKeys, type MediaStoreShape } from "../services/MediaStore.ts";
import { ReadModels, type ReadModelsShape, type RecordedTrack } from "../services/ReadModels.ts";
import { SessionAssembly } from "../services/SessionAssembly.ts";
import { Attempt, runKey, step, StepFailed } from "../workflows/steps.ts";
import { afterLook, defaultWaitTimes, notWaitedYet, rawPrefix, type Look, type WaitTimes } from "./finish.ts";
import { currentRecordings, reassemblyIdempotencyKey, relayRecordOf } from "./reassemble.ts";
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

// ---------------------------------------------------------------------------
// The workflow and what its steps store
// ---------------------------------------------------------------------------

/** How a session's run ended, or `failed` when it is parked for a person. */
export type AssemblyOutcome =
  /** `SessionAssembled` was recorded (or had been, by an earlier run with the same key). */
  | "assembled"
  /** The session was not waiting for assembly: not found, still recording, already ready, or deleted meanwhile. */
  | "skipped"
  /** The night recorded nothing and was deleted. */
  | "deleted"
  /** Nothing was recorded; the session is still "assembling" and its run waits for an admin. */
  | "failed";

export const SessionAssemblyWorkflow = Workflow.make("SessionAssembly", {
  payload: { sessionId: Id, attempt: Attempt },
  success: Schema.Literals(["assembled", "skipped", "deleted"]),
  error: StepFailed,
  idempotencyKey: ({ sessionId, attempt }) => runKey(sessionId, attempt),
})
  // A step that fails parks the run for an admin instead of ending it.
  .annotate(Workflow.SuspendOnFailure, true);

/**
 * An admin's "assemble this session again" (`reassemble.ts`): an assembled
 * session's recordings measured afresh, their previews made again, and the
 * result recorded as `SessionReassembled`. Each request is a run of its own
 * (`request` is a new id per request); markers, matches and clips are left
 * as they are.
 */
export const SessionReassemblyWorkflow = Workflow.make("SessionReassembly", {
  payload: { sessionId: Id, request: Id, requestedByUserId: Schema.String, attempt: Attempt },
  success: Schema.Literals(["reassembled", "skipped"]),
  error: StepFailed,
  idempotencyKey: ({ sessionId, request, attempt }) => runKey(`${sessionId}/${request}`, attempt),
}).annotate(Workflow.SuspendOnFailure, true);

const Looked = Schema.Struct({
  status: Schema.Literals(["gone", "recording", "assembling", "ready"]),
  activeRecordings: Schema.Number,
  recordedTracks: Schema.Number,
  rawFiles: Schema.Number,
});

/** A recording as the log has it. Bucket keys, never links. */
const Recorded = Schema.Struct({
  trackId: Id,
  kind: TrackKind,
  label: Schema.String,
  ownerUserId: Schema.optionalKey(Schema.String),
  startedAt: Schema.String,
  endedAt: Schema.String,
  file: Schema.String,
  mimeType: Schema.String,
});

const Night = Schema.Union([
  Schema.Struct({ _tag: Schema.tag("Skip") }),
  Schema.Struct({ _tag: Schema.tag("Tracks"), startedAt: Schema.String, tracks: Schema.Array(Recorded) }),
]);

/** What ffprobe found, or nothing for a recording that is left out. */
const Measured = Schema.Struct({
  info: Schema.NullOr(
    Schema.Struct({
      duration: Schema.Number,
      video: Schema.NullOr(
        Schema.Struct({ codec: Schema.String, width: Schema.Number, height: Schema.Number, fps: Schema.Number }),
      ),
      audio: Schema.Array(Schema.Struct({ codec: Schema.String, channels: Schema.Number })),
    }),
  ),
});

/** The key the preview was uploaded to, or nothing for a track whose preview could not be encoded. */
const Previewed = Schema.Struct({ key: Schema.NullOr(Schema.String) });

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface SessionAssemblyInProcessOptions {
  /**
   * Which media server recorded the nights this assembles. It decides one
   * thing: how "is anything still being recorded" is answered. LiveKit is
   * asked how many recordings of the room are in progress. The relay makes
   * its files when the room closes and reports them all at once, so there
   * the answer is "until its report has arrived" (`roomClosedReported`).
   * Default `livekit`.
   */
  readonly recorder?: LiveBackend;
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
  /** How long to wait between looks at a night whose recordings may not all be in. Default: `defaultWaitTimes`. */
  readonly waitTimes?: Partial<WaitTimes>;
  /**
   * How many times a step that needs storage or the event log (looking,
   * saving a preview, recording) is tried before it fails and parks the
   * run. Default 3.
   */
  readonly stepAttempts?: number;
  /** The pause before try number `next` of such a step. Default: 2 s, 4 s, … */
  readonly stepRetryDelay?: (next: number) => Duration.Input;
  /** Called when a session's run ends or is parked as failed (not when the server is shutting down). For tests and logs. */
  readonly onFinished?: (sessionId: Id, outcome: AssemblyOutcome) => void;
}

/** An error's text for the log, without the signatures of any links in it. */
const describe = (error: unknown): string =>
  redactLinks(
    typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error),
  );

// ---------------------------------------------------------------------------
// The steps
// ---------------------------------------------------------------------------

interface Parts {
  readonly readModels: ReadModelsShape;
  readonly media: MediaStoreShape;
  readonly commands: SessionCommandsShape;
  readonly livekit: LiveKitShape;
}

const makeSteps = (parts: Parts, options: SessionAssemblyInProcessOptions, turn: Semaphore.Semaphore) => {
  const { readModels, media, commands, livekit } = parts;
  const tempRoot = options.tempRoot ?? tmpdir();
  const tools = options.tools ?? ffmpegMediaTools;
  const attempts = Math.max(1, options.attempts ?? 2);
  const retryDelay = options.retryDelay ?? Duration.seconds(5);
  const linkSeconds = options.linkSeconds ?? 24 * 60 * 60;
  const sturdy = {
    attempts: options.stepAttempts ?? 3,
    ...(options.stepRetryDelay === undefined ? {} : { retryDelay: options.stepRetryDelay }),
  };

  const linkTo = (key: string) => media.urlFor(key, { expiresInSeconds: linkSeconds });

  /** Runs `effect` again after a pause if it fails, up to `attempts` times in all. */
  const persistently = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.gen(function* () {
      for (let attempt = 1; ; attempt++) {
        const exit = yield* Effect.exit(effect);
        if (Exit.isSuccess(exit)) return exit.value;
        if (attempt >= attempts || Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.failCause(exit.cause);
        yield* Effect.sleep(retryDelay);
      }
    });

  /**
   * Encodes one track's preview into `directory`. Links are made here, just
   * before they are used: they expire, and the track may have waited hours
   * behind the encodes before it.
   */
  const encodePreview = (track: PlacedTrack, all: ReadonlyArray<PlacedTrack>, output: string) =>
    Effect.gen(function* () {
      const video = track.info.video!;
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

  return {
    /** One look at the session: where it stands, and whether anything is still being recorded. */
    look: (sessionId: Id, n: number) =>
      step({
        name: `look/${n}`,
        success: Looked,
        ...sturdy,
        execute: Effect.gen(function* () {
          // `start` is called right after the session is ended; let the read side see that.
          yield* readModels.caughtUp;
          const session = yield* readModels.getSession(sessionId);
          const nothing = { activeRecordings: 0, recordedTracks: 0, rawFiles: 0 };
          if (session === undefined) return { status: "gone", ...nothing } satisfies Look;
          if (session.status !== "assembling") return { status: session.status, ...nothing } satisfies Look;
          const recordedTracks = session.recordedTracks.length;
          if (options.recorder === "relay") {
            // Only two places in the room's raw folder say anything here:
            // `recorded.json` (the relay has finished the room) and `files/`
            // (the recordings it made). The packet log and the manifests
            // beside them are not recordings and are not counted.
            const finished = (yield* media.list(relayKeys.recorded(sessionId))).some(
              (object) => object.key === relayKeys.recorded(sessionId),
            );
            const files = finished ? (yield* media.list(relayKeys.filePrefix(sessionId))).map((object) => object.key) : [];
            // A file the log has not heard of is a report still on its way,
            // or lost: the close is being asked for again (`relay/RoomWorkflows.ts`),
            // which sends it again. So this waits, where LiveKit's lost
            // webhooks leave the night for a person.
            const reported = roomClosedReported({ finished, files, session });
            return { status: "assembling", activeRecordings: reported ? 0 : 1, recordedTracks, rawFiles: 0 } satisfies Look;
          }
          // With the media server gone, nothing is recording there any more.
          const activeRecordings = yield* livekit
            .activeRecordings(sessionId)
            .pipe(Effect.catchTag("LiveKitUnavailable", () => Effect.succeed(0)));
          const rawFiles =
            recordedTracks > 0 || activeRecordings > 0 ? 0 : (yield* media.list(rawPrefix(sessionId))).length;
          return { status: "assembling", activeRecordings, recordedTracks, rawFiles } satisfies Look;
        }).pipe(Effect.annotateLogs({ sessionId })),
      }),

    /** Deletes a night that recorded nothing. One that is already gone is fine. */
    deleteEmpty: (sessionId: Id) =>
      step({
        name: "delete-empty",
        success: Schema.Void,
        ...sturdy,
        execute: Effect.logInfo("deleting a night that recorded nothing").pipe(
          Effect.andThen(
            commands.delete(sessionId, { cause: { _tag: "System" }, idempotencyKey: `session-assembly:delete:${sessionId}` }),
          ),
          Effect.catchTags({ NotFound: () => Effect.void, Rejected: () => Effect.void }),
          // On the relay the room's folders hold a packet log and manifests
          // even when no track left a file. Nothing points at them now.
          Effect.andThen(
            Effect.forEach(options.recorder === "relay" ? relayKeys.roomPrefixes(sessionId) : [], (prefix) => media.deletePrefix(prefix), {
              discard: true,
            }),
          ),
          Effect.annotateLogs({ sessionId }),
        ),
      }),

    /**
     * The recordings this run assembles. Read once and stored, so that a run
     * which is restarted half way works on the same set as before. A
     * recording reported after this is not in the session.
     */
    tracks: (sessionId: Id) =>
      step({
        name: "tracks",
        success: Night,
        ...sturdy,
        execute: Effect.gen(function* () {
          yield* readModels.caughtUp;
          const session = yield* readModels.getSession(sessionId);
          if (session === undefined || session.status !== "assembling") return { _tag: "Skip" as const };
          const seen = new Set<string>();
          // Two recordings under one id would overwrite each other's preview.
          const tracks = session.recordedTracks.filter((track) => !seen.has(track.trackId) && seen.add(track.trackId));
          return { _tag: "Tracks" as const, startedAt: session.startedAt, tracks };
        }),
      }),

    /**
     * What the track's file holds, read through a link. A file that is
     * missing, unreadable or empty is left out of the session.
     */
    measure: (sessionId: Id, recorded: RecordedTrack) =>
      step({
        name: `measure/${recorded.trackId}`,
        success: Measured,
        execute: persistently(
          Effect.gen(function* () {
            const info = yield* tools.probe(yield* linkTo(recorded.file));
            if (!isUsable(info)) {
              return yield* new MediaToolError({ tool: "ffprobe", message: "the file has no picture, no sound, or no length" });
            }
            return { info: { duration: info.duration, video: info.video ?? null, audio: info.audio } };
          }),
        ).pipe(
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning(`track ${recorded.trackId} left out: ${recorded.file} could not be read: ${describe(error)}`),
              { info: null },
            ),
          ),
          // One piece of media work at a time, across every session being assembled.
          Semaphore.withPermit(turn),
          Effect.annotateLogs({ sessionId }),
        ),
      }),

    /**
     * Encodes one track's preview and uploads it, when it is this track's
     * turn (encoding uses every core, so two at once would only make both
     * slower). A preview that cannot be encoded costs the session that one
     * track. A preview that cannot be saved means storage is in trouble: the
     * step fails and is tried again when the run is continued.
     */
    preview: (sessionId: Id, track: PlacedTrack, all: ReadonlyArray<PlacedTrack>) =>
      step({
        name: `preview/${track.recorded.trackId}`,
        success: Previewed,
        ...sturdy,
        execute: Effect.acquireUseRelease(
          Effect.promise(() => mkdtemp(join(tempRoot, "assembly-"))),
          (directory) =>
            Effect.gen(function* () {
              const key = mediaKeys.preview(sessionId, track.recorded.trackId);
              const output = join(directory, `${track.recorded.trackId}.mp4`);
              const encoded = yield* Effect.result(persistently(encodePreview(track, all, output)));
              if (encoded._tag === "Failure") {
                yield* Effect.logWarning(
                  `track ${track.recorded.trackId} left out: its preview could not be made: ${describe(encoded.failure)}`,
                );
                return { key: null };
              }
              yield* media.putFile(key, output, { contentType: "video/mp4" });
              return { key };
            }),
          // Whatever happened, the temporary files go.
          (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
        ).pipe(Semaphore.withPermit(turn), Effect.annotateLogs({ sessionId })),
      }),

    /**
     * Records the assembled session. If the session was deleted while it was
     * being assembled, nothing will ever point at the previews just
     * uploaded, so they go and the run is over. Any other refusal fails the
     * step with the previews kept.
     */
    record: (
      sessionId: Id,
      input: Parameters<SessionCommandsShape["assemble"]>[1],
      previews: ReadonlyArray<string>,
    ) =>
      step({
        name: "record",
        success: Schema.Literals(["assembled", "skipped"]),
        ...sturdy,
        execute: commands
          .assemble(sessionId, input, { cause: { _tag: "System" }, idempotencyKey: assemblyIdempotencyKey(sessionId) })
          .pipe(
            // Wait for the read side to show the session as ready, so whoever asks next sees it.
            Effect.andThen(readModels.caughtUp),
            Effect.as("assembled" as const),
            Effect.catchTags({
              NotFound: (error) => refused(sessionId, previews, error),
              Rejected: (error) => refused(sessionId, previews, error),
            }),
            Effect.annotateLogs({ sessionId }),
          ),
      }),

    /**
     * The recordings an assembled session is assembled again from, fixed
     * for this run: the log's, with the times of the relay's current record
     * of the room where it has one (its files may have been made again).
     */
    reassemblyTracks: (sessionId: Id) =>
      step({
        name: "tracks",
        success: Night,
        ...sturdy,
        execute: Effect.gen(function* () {
          yield* readModels.caughtUp;
          const session = yield* readModels.getSession(sessionId);
          if (session === undefined || session.status !== "ready") return { _tag: "Skip" as const };
          const seen = new Set<string>();
          const unique = session.recordedTracks.filter((track) => !seen.has(track.trackId) && seen.add(track.trackId));
          let record: ReturnType<typeof relayRecordOf> = undefined;
          if (options.recorder === "relay") {
            const there = (yield* media.list(relayKeys.recorded(sessionId))).some((object) => object.key === relayKeys.recorded(sessionId));
            if (there) record = relayRecordOf(new TextDecoder().decode(yield* readObject(media, relayKeys.recorded(sessionId))), sessionId);
          }
          return { _tag: "Tracks" as const, startedAt: session.startedAt, tracks: currentRecordings(sessionId, unique, record) };
        }).pipe(Effect.annotateLogs({ sessionId })),
      }),

    /** Records the session assembled again. A session deleted or not ready meanwhile is left alone. */
    recordReassembly: (
      sessionId: Id,
      request: Id,
      requestedByUserId: string,
      input: Parameters<SessionCommandsShape["assemble"]>[1],
    ) =>
      step({
        name: "record",
        success: Schema.Literals(["reassembled", "skipped"]),
        ...sturdy,
        execute: commands
          .reassemble(sessionId, { requestedByUserId, ...input }, { cause: { _tag: "User", userId: requestedByUserId }, idempotencyKey: reassemblyIdempotencyKey(sessionId, request) })
          .pipe(
            Effect.andThen(readModels.caughtUp),
            Effect.as("reassembled" as const),
            Effect.catchTags({ NotFound: () => Effect.succeed("skipped" as const), Rejected: () => Effect.succeed("skipped" as const) }),
            Effect.annotateLogs({ sessionId }),
          ),
      }),
  };

  /** The log would not take the assembly. Gone for good if the session is; a failure otherwise. */
  function refused<E>(sessionId: Id, previews: ReadonlyArray<string>, error: E) {
    return Effect.gen(function* () {
      if ((yield* readModels.getSession(sessionId)) !== undefined) return yield* Effect.fail(error);
      for (const key of previews) yield* Effect.ignore(media.deletePrefix(key));
      return "skipped" as const;
    });
  }
};

// ---------------------------------------------------------------------------
// The workflow's body: which step follows which
// ---------------------------------------------------------------------------

const toMediaInfo = (info: NonNullable<(typeof Measured.Type)["info"]>): MediaInfo => ({
  duration: info.duration,
  video: info.video ?? undefined,
  audio: info.audio,
});

const body = (steps: ReturnType<typeof makeSteps>, times: WaitTimes) =>
  Effect.fn(function* ({ sessionId }: { readonly sessionId: Id }) {
    // 1. Wait for the night's last recording (or find there is nothing to do).
    let waited = notWaitedYet;
    for (let n = 1; ; n++) {
      const next = afterLook(yield* steps.look(sessionId, n), waited, times);
      if (next._tag === "Skip") return "skipped" as const;
      if (next._tag === "Delete") {
        yield* steps.deleteEmpty(sessionId);
        return "deleted" as const;
      }
      if (next._tag === "NeedsAttention") return yield* new StepFailed({ step: `look/${n}`, message: next.reason });
      if (next._tag === "Assemble") break;
      waited = next.waited;
      yield* DurableClock.sleep({ name: `wait/${n}`, duration: Duration.seconds(next.seconds) });
    }

    // 2. and 3. Measure every recording, place it, and make the previews.
    const night = yield* steps.tracks(sessionId);
    if (night._tag === "Skip") return "skipped" as const;
    const { input, previews } = yield* measureAndPreview(steps, sessionId, night);

    // 4. Record it.
    return yield* steps.record(sessionId, input, previews);
  });

/**
 * Measures every recording of `night`, places it on the session's
 * timeline and makes a preview for every game picture and camera: what an
 * assembly records. Shared by the first assembly and by an admin's
 * reassembly, so both treat a track that cannot be read the same way.
 */
const measureAndPreview = (steps: ReturnType<typeof makeSteps>, sessionId: Id, night: Extract<typeof Night.Type, { _tag: "Tracks" }>) =>
  Effect.gen(function* () {
    const placed: Array<PlacedTrack> = [];
    for (const recorded of night.tracks) {
      const { info } = yield* steps.measure(sessionId, recorded);
      if (info !== null) placed.push(placeTrack(night.startedAt, { recorded, info: toMediaInfo(info) }));
    }
    if (placed.length === 0) {
      return yield* new StepFailed({
        step: "measure",
        message: `none of the session's ${night.tracks.length} recordings could be read`,
      });
    }
    const previews = new Map<string, string>();
    const dropped = new Set<string>();
    for (const track of placed) {
      if (track.previewKind === "none") continue;
      const { key } = yield* steps.preview(sessionId, track, placed);
      if (key === null) dropped.add(track.recorded.trackId);
      else previews.set(track.recorded.trackId, key);
    }
    const kept = placed.filter((track) => !dropped.has(track.recorded.trackId));
    const referenceTrackId = referenceTrackOf(kept);
    if (referenceTrackId === undefined) {
      return yield* new StepFailed({ step: "preview", message: "no preview could be made for any of the session's recordings" });
    }
    return {
      input: {
        duration: sessionDuration(kept),
        referenceTrackId,
        tracks: kept.map((track) => toAssembledTrack(track, previews.get(track.recorded.trackId))),
      },
      previews: [...previews.values()],
    };
  });

/** An admin's reassembly: the same work on an assembled session, recorded as `SessionReassembled`. */
const reassemblyBody = (steps: ReturnType<typeof makeSteps>) =>
  Effect.fn(function* ({ sessionId, request, requestedByUserId }: { readonly sessionId: Id; readonly request: Id; readonly requestedByUserId: string }) {
    const night = yield* steps.reassemblyTracks(sessionId);
    if (night._tag === "Skip") return "skipped" as const;
    const { input } = yield* measureAndPreview(steps, sessionId, night);
    return yield* steps.recordReassembly(sessionId, request, requestedByUserId, input);
  });

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

export const makeSessionAssemblyInProcess = (
  options: SessionAssemblyInProcessOptions = {},
): Layer.Layer<SessionAssembly, never, ReadModels | MediaStore | SessionCommands | LiveKit | WorkflowEngine> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const parts: Parts = {
        readModels: yield* ReadModels,
        media: yield* MediaStore,
        commands: yield* SessionCommands,
        livekit: yield* LiveKit,
      };
      const engine = yield* WorkflowEngine;
      const turn = yield* Semaphore.make(1);
      const steps = makeSteps(parts, options, turn);
      const run = body(steps, { ...defaultWaitTimes, ...options.waitTimes });

      /** Tells `onFinished`, and the log, how a run ended or that it is parked. */
      const reported = (payload: { readonly sessionId: Id }) =>
        run(payload).pipe(
          Effect.tap((outcome) => Effect.sync(() => options.onFinished?.(payload.sessionId, outcome))),
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              if (Exit.isSuccess(exit)) return;
              // The engine stops a run by interrupting it: to wait, at
              // shutdown, and when a step has failed. Only the last is a failure.
              const stepFailed = (yield* WorkflowInstance).failed;
              if (Cause.hasInterruptsOnly(exit.cause) && !stepFailed) return;
              yield* Effect.logError(
                "session assembly failed; its run is parked until an admin continues or restarts it",
                Cause.hasInterruptsOnly(exit.cause) ? "a step failed" : Cause.squash(exit.cause),
              );
              options.onFinished?.(payload.sessionId, "failed");
            }),
          ),
          Effect.annotateLogs({ sessionId: payload.sessionId }),
        );

      const registered = Layer.merge(
        SessionAssemblyWorkflow.toLayer(reported),
        SessionReassemblyWorkflow.toLayer((payload) => reassemblyBody(steps)(payload).pipe(Effect.annotateLogs({ sessionId: payload.sessionId }))),
      );
      const service = Layer.succeed(SessionAssembly, {
        start: (sessionId) =>
          // The contract takes any string, but only a real id names a session.
          Schema.is(Id)(sessionId)
            ? SessionAssemblyWorkflow.execute({ sessionId }, { discard: true }).pipe(
                Effect.provideService(WorkflowEngine, engine),
                Effect.asVoid,
                // The session's end is on the log, and the log is what starts
                // runs (`workflows/triggers.ts`): it will be started from there.
                Effect.catchCause((cause) => Effect.logError("could not start a session's assembly", cause)),
                Effect.annotateLogs({ sessionId }),
              )
            : Effect.logError(`cannot assemble a session with the malformed id ${JSON.stringify(sessionId)}`),
        reassemble: (sessionId, requestedByUserId) =>
          Effect.gen(function* () {
            const request = newId();
            const payload = { sessionId, request, requestedByUserId };
            yield* SessionReassemblyWorkflow.execute(payload, { discard: true }).pipe(Effect.provideService(WorkflowEngine, engine));
            return { workflow: SessionReassemblyWorkflow._tag, executionId: yield* SessionReassemblyWorkflow.executionId(payload) };
          }),
      });
      return Layer.merge(registered, service);
    }),
  );

/** `SessionAssembly` in this process, with real ffmpeg. */
export const SessionAssemblyInProcess = makeSessionAssemblyInProcess();
