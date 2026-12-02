/**
 * The offline pass (DECISIONS.md D47): an assembled night's game feed is
 * watched by its game's detector from start to end, and that run then
 * replaces the live one (and any earlier offline one). A durable workflow
 * in the pattern of D39. Off unless `DETECTION_OFFLINE=on`.
 *
 * Started by `SessionAssembled` (from the moment the setting is switched
 * on; earlier nights are not gone back over) and by an admin's request for
 * one night (`POST /api/admin/sessions/<id>/detect`), which may say which
 * game a night of no game yet is.
 *
 *   plan        in:  the session's id (and the game asked for)
 *               out: Skip { reason } | Run { module, feed, files, offsets }
 *       Which game, which detector, which recordings. A night with no game,
 *       a game with no detector or none installed here, or no game feed:
 *       nothing to do, said in the reason.
 *
 *   detect      in:  the plan
 *               out: how many observations, how many were sent, events made
 *       Runs the detector program over the recordings (read through signed
 *       links made inside the step and never stored) as a child process,
 *       and sends its observations to `Detection.observe` as they come,
 *       under this run's own id. A program that crashes fails the step,
 *       which is tried again from the start: every observation sent twice
 *       is the same observation (D34's idempotency keys), so that is safe.
 *       One detector at a time on this server.
 *
 *   supersede   in:  the run's id
 *               out: the runs it replaced
 *       `Detection.supersede`: this run is now the one that counts. Not
 *       done when the pass recorded nothing at all (a feed it could not
 *       read): the live run's matches are kept, and the run ends as
 *       `nothing-seen`.
 *
 * The run's id is `offline-<attempt>`, so an admin's restart (the next
 * attempt) is a new run that replaces this one.
 */
import { Id, type AssembledTrack } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Workflow from "effect/workflow/Workflow";
import type { WorkflowEngine } from "effect/workflow/WorkflowEngine";
import { Detection, type DetectionShape } from "../services/Detection.ts";
import { MediaStore, type MediaStoreShape } from "../services/MediaStore.ts";
import { Modules, type ModulesShape } from "../services/Modules.ts";
import { ReadModels, type ReadModelsShape } from "../services/ReadModels.ts";
import { Attempt, runKey, step, StepFailed } from "../workflows/steps.ts";
import { detectorFor, isRecorded, offlineFeedOf, runDetectorProgram } from "./program.ts";

export const SessionDetectionWorkflow = Workflow.make("SessionDetection", {
  payload: { sessionId: Id, attempt: Attempt, moduleId: Schema.optionalKey(Schema.String) },
  success: Schema.Literals(["detected", "nothing-seen", "skipped"]),
  error: StepFailed,
  idempotencyKey: ({ sessionId, attempt }) => runKey(sessionId, attempt),
}).annotate(Workflow.SuspendOnFailure, true);

/** The run id of an offline pass: one per attempt, so a restart replaces the run before it. */
export const offlineRunId = (attempt: number | undefined): string => `offline-${attempt ?? 0}`;

const Plan = Schema.Union([
  Schema.Struct({ _tag: Schema.tag("Skip"), reason: Schema.String }),
  Schema.Struct({
    _tag: Schema.tag("Run"),
    moduleId: Schema.String,
    /** The game feed's picture track: the feed the observations are about. */
    feedId: Id,
    /** Where that track starts on the session's timeline. */
    offset: Schema.Number,
    picture: Schema.String,
    /** The feed's sound, when it is a file of its own, and where it starts on the picture's timeline. */
    sound: Schema.optionalKey(Schema.Struct({ key: Schema.String, offsetSeconds: Schema.Number })),
  }),
]);
export type Plan = typeof Plan.Type;

const Detected = Schema.Struct({ observations: Schema.Int, sent: Schema.Int, events: Schema.Int });
const Superseded = Schema.Struct({ supersededRunIds: Schema.Array(Schema.String) });

export interface SessionDetectionOptions {
  /** Each module's detector program (`DETECTORS`). */
  readonly programs: Readonly<Record<string, string>>;
  /** How long the links to the recordings last. Default 12 hours: a long night on a slow machine. */
  readonly linkSeconds?: number;
}

/** Plain: what to do for a session, given what the read side says of it. */
export const planDetection = (
  session:
    | {
        readonly status: string;
        readonly moduleId?: string;
        readonly tracks: ReadonlyArray<AssembledTrack>;
        /** When each recording began and ended (ISO 8601), to find the longest game feed. */
        readonly recordedTracks?: ReadonlyArray<{ readonly trackId: string; readonly startedAt: string; readonly endedAt: string }>;
      }
    | undefined,
  modules: ModulesShape,
  programs: Readonly<Record<string, string>>,
  asked: string | undefined,
): Plan => {
  if (session === undefined) return { _tag: "Skip", reason: "the session is gone" };
  if (session.status !== "ready") return { _tag: "Skip", reason: "the session is not assembled" };
  if (asked !== undefined && session.moduleId !== undefined && asked !== session.moduleId) {
    return { _tag: "Skip", reason: `the session is a night of ${session.moduleId}, not ${asked}` };
  }
  const moduleId = session.moduleId ?? asked;
  if (moduleId === undefined) return { _tag: "Skip", reason: "the session is a night of no game" };
  const detector = detectorFor(modules.all, programs, moduleId);
  if (detector === undefined) return { _tag: "Skip", reason: `no detector for ${moduleId} is installed here` };
  const lengths = new Map((session.recordedTracks ?? []).map((each) => [each.trackId, (Date.parse(each.endedAt) - Date.parse(each.startedAt)) / 1000]));
  const feed = offlineFeedOf(session.tracks, lengths);
  if (feed === undefined) return { _tag: "Skip", reason: "the session has no game feed" };
  return {
    _tag: "Run",
    moduleId,
    feedId: feed.picture.trackId,
    offset: feed.picture.offset,
    picture: feed.picture.original,
    ...(feed.sound === undefined ? {} : { sound: { key: feed.sound.original, offsetSeconds: feed.sound.offset - feed.picture.offset } }),
  };
};

interface Parts {
  readonly readModels: ReadModelsShape;
  readonly modules: ModulesShape;
  readonly media: MediaStoreShape;
  readonly detection: DetectionShape;
  readonly oneAtATime: Semaphore.Semaphore;
}

const makeSteps = (parts: Parts, options: SessionDetectionOptions) => ({
  plan: (sessionId: Id, asked: string | undefined) =>
    step({
      name: "plan",
      success: Plan,
      attempts: 3,
      execute: Effect.gen(function* () {
        yield* parts.readModels.caughtUp;
        return planDetection(yield* parts.readModels.getSession(sessionId), parts.modules, options.programs, asked);
      }),
    }),

  detect: (sessionId: Id, runId: string, plan: Extract<Plan, { _tag: "Run" }>) =>
    step({
      name: "detect",
      success: Detected,
      attempts: 2,
      execute: Semaphore.withPermit(parts.oneAtATime)(
        Effect.gen(function* () {
          const detector = detectorFor(parts.modules.all, options.programs, plan.moduleId);
          if (detector === undefined) return yield* Effect.fail(new Error(`no detector for ${plan.moduleId} is installed here`));
          const expiresInSeconds = options.linkSeconds ?? 12 * 60 * 60;
          const picture = yield* parts.media.urlFor(plan.picture, { expiresInSeconds });
          const sound = plan.sound === undefined ? undefined : { file: yield* parts.media.urlFor(plan.sound.key, { expiresInSeconds }), offsetSeconds: plan.sound.offsetSeconds };
          let sent = 0;
          let events = 0;
          const started = Date.now();
          const result = yield* runDetectorProgram({
            command: detector.program,
            args: detector.description.offlineArgs({ picture, ...(sound === undefined ? {} : { sound }) }),
            batch: 200,
            onObservations: (batch) =>
              Effect.gen(function* () {
                const wanted = batch.filter((each) => isRecorded(detector.description, each));
                if (wanted.length === 0) return;
                const done = yield* parts.detection.observe({
                  sessionId, feedId: plan.feedId, runId, moduleId: plan.moduleId, offsetSeconds: plan.offset, observations: wanted,
                });
                sent += wanted.length;
                events += done.events;
              }),
          });
          yield* Effect.logInfo(
            `offline detection of session ${sessionId}: ${result.observations} observations, ${sent} sent, ${events} events, in ${Math.round((Date.now() - started) / 1000)} s`,
          );
          return { observations: result.observations, sent, events };
        }),
      ),
    }),

  supersede: (sessionId: Id, runId: string) =>
    step({
      name: "supersede",
      success: Superseded,
      attempts: 3,
      execute: parts.detection.supersede({ sessionId, runId }),
    }),
});

const body = (steps: ReturnType<typeof makeSteps>) =>
  Effect.fn(function* ({ sessionId, attempt, moduleId }: { readonly sessionId: Id; readonly attempt?: number; readonly moduleId?: string }) {
    const plan = yield* steps.plan(sessionId, moduleId);
    if (plan._tag === "Skip") return "skipped" as const;
    const runId = offlineRunId(attempt);
    const detected = yield* steps.detect(sessionId, runId, plan);
    // A pass that recorded nothing at all (a feed that could not be read, a night with no game) does not
    // replace what the live run saw: replacing it would take every match away.
    if (detected.events === 0) return "nothing-seen" as const;
    yield* steps.supersede(sessionId, runId);
    return "detected" as const;
  });

/** Registers the workflow. */
export const sessionDetection = (
  options: SessionDetectionOptions,
): Layer.Layer<never, never, ReadModels | Modules | MediaStore | Detection | WorkflowEngine> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const parts: Parts = {
        readModels: yield* ReadModels,
        modules: yield* Modules,
        media: yield* MediaStore,
        detection: yield* Detection,
        oneAtATime: yield* Semaphore.make(1),
      };
      return SessionDetectionWorkflow.toLayer(body(makeSteps(parts, options)));
    }),
  );
