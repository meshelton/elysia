/**
 * Rendering a clip, as a durable workflow (DECISIONS.md D39).
 *
 * One clip is one run, and the run's key is the clip's id: asking twice, or
 * asking again after a restart, is the same run and renders nothing twice.
 * `ClipRendering.start` only starts the run and returns. The engine carries
 * it through its steps, and after a crash or a restart it goes on from the
 * last step that finished.
 *
 * The steps, in order (each is described where it is made, below):
 *
 *   find            look the clip up; is there anything to render?
 *   ask-renderer    only with a renderer configured: sign links, send the job
 *   check-upload    is what the renderer says it uploaded really in the bucket?
 *   render-here     sign links, run ffmpeg in this process, upload
 *   record-result   `ClipCommands.complete`
 *   clean-up        empty the clip's folder in the bucket
 *   record-failure  `ClipCommands.fail`
 *
 * What a step returns is stored in the database, so no step returns a link
 * or a token: `ask-renderer` and `render-here` sign what they need while
 * they run, which is also what "links signed only when the render starts"
 * needs. `ask-renderer` and `render-here` share one set of turns, so at most
 * `concurrency` clips are being made at any moment, whoever makes them.
 *
 * How a run can end:
 *
 * - `rendered`: `ClipRendered` is on the clip.
 * - `failed`: `ClipFailed` is on the clip with one of the fixed phrases of
 *   D25 (`failureReason`), and its folder in the bucket is empty.
 * - `skipped`: the clip was not waiting to be rendered (already rendered or
 *   failed, by an earlier version of the server or a run before this one).
 * - It does not end: recording the outcome failed because the event log could
 *   not be written. The run is parked as failed, the uploaded file is kept,
 *   and continuing the run records it (`workflows/runs.ts`).
 * - An admin abandons it: the clip is recorded as failed and its folder emptied.
 */
import { Id } from "@smash-clips/core";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Workflow from "effect/workflow/Workflow";
import { WorkflowEngine } from "effect/workflow/WorkflowEngine";
import { Clipper, ClipRenderError, ClipRendering, type ClipperShape } from "../services/Clipper.ts";
import { ClipCommands, type ClipCommandsShape } from "../services/Commands.ts";
import { MediaStore, mediaKeys, type MediaStoreShape } from "../services/MediaStore.ts";
import { ReadModels, type ReadModelsShape } from "../services/ReadModels.ts";
import { Attempt, runKey, step, StepFailed } from "../workflows/steps.ts";
import { CannotRender, failureReason, loadClipJob, produceInProcess, systemContext } from "./ClipRenderingInProcess.ts";
import { askRenderer, uploadedAsReported, type RendererConfig } from "./ClipRenderingRemote.ts";

// ---------------------------------------------------------------------------
// The workflow and what its steps store
// ---------------------------------------------------------------------------

export const ClipRenderOutcome = Schema.Literals(["rendered", "failed", "skipped"]);
export type ClipRenderOutcome = typeof ClipRenderOutcome.Type;

export const ClipRenderWorkflow = Workflow.make("ClipRender", {
  payload: { clipId: Id, attempt: Attempt },
  success: ClipRenderOutcome,
  error: StepFailed,
  idempotencyKey: ({ clipId, attempt }) => runKey(clipId, attempt),
})
  // A step that fails parks the run for an admin instead of ending it.
  .annotate(Workflow.SuspendOnFailure, true);

/** What `find` found. `key` is where the clip's file goes in the bucket. */
const Found = Schema.Union([
  Schema.Struct({ _tag: Schema.tag("Render"), key: Schema.String }),
  Schema.Struct({ _tag: Schema.tag("Skip") }),
  Schema.Struct({ _tag: Schema.tag("Cannot"), reason: Schema.String }),
]);

/** A finished file, as `ClipRendered` records it. The two timings are the renderer's own, for the log. */
const Rendered = Schema.Struct({
  duration: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
  sizeBytes: Schema.Number,
  renderSeconds: Schema.optionalKey(Schema.Number),
  uploadSeconds: Schema.optionalKey(Schema.Number),
});

/** How an attempt to make the file went. `reason` is one of `failureReason`'s phrases. */
const Made = Schema.Union([
  Schema.Struct({ _tag: Schema.tag("Rendered"), result: Rendered }),
  Schema.Struct({ _tag: Schema.tag("Failed"), reason: Schema.String }),
  Schema.Struct({ _tag: Schema.tag("RenderHere"), why: Schema.String }),
]);
type Made = typeof Made.Type;

const Checked = Schema.Struct({ ok: Schema.Boolean, why: Schema.optionalKey(Schema.String) });
const Recorded = Schema.Struct({ recorded: Schema.Boolean, reason: Schema.optionalKey(Schema.String) });

/** The reason on a clip whose run an admin abandoned. */
export const ABANDONED = "rendering was stopped by an admin";

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface ClipRenderingOptions {
  /** How many clips are produced at once; the rest wait their turn. Default 1, as on the current site. */
  readonly concurrency?: number;
  /**
   * Read models trail the event log by a moment, and `start` is called right
   * after the request is recorded. So a clip that is not there yet is looked
   * for again: up to `lookupAttempts` times, `lookupDelay` apart.
   */
  readonly lookupAttempts?: number;
  readonly lookupDelay?: Duration.Input;
  /** How many times recording an outcome is tried when the event log cannot be written. Default 3. */
  readonly recordAttempts?: number;
  /** The pause before try number `next` of recording. Default: 2 s, 4 s, … */
  readonly recordRetryDelay?: (next: number) => Duration.Input;
}

export interface ClipRenderingInProcessOptions extends ClipRenderingOptions {
  /** Where temporary files go. Default: the system's temporary directory. */
  readonly tempRoot?: string;
}

// ---------------------------------------------------------------------------
// The steps
// ---------------------------------------------------------------------------

interface Parts {
  readonly readModels: ReadModelsShape;
  readonly media: MediaStoreShape;
  readonly clipper: ClipperShape;
  readonly commands: ClipCommandsShape;
  readonly renderer?: RendererConfig;
}

/** A failure of the work itself becomes `Failed` with a fixed phrase; the detail goes to the log. */
const failedAs = (cause: Cause.Cause<unknown>): Effect.Effect<Made> =>
  Cause.hasInterruptsOnly(cause)
    ? // Shutting down. Nothing is recorded: the step runs again at the next start.
      Effect.failCause(cause as Cause.Cause<never>)
    : Effect.as(Effect.logError("clip render failed", cause), { _tag: "Failed" as const, reason: failureReason(cause) });

const makeSteps = (parts: Parts, options: ClipRenderingInProcessOptions, slots: Semaphore.Semaphore) => {
  const { readModels, media, clipper, commands, renderer } = parts;
  const lookupAttempts = Math.max(1, options.lookupAttempts ?? 20);
  const lookupDelay = options.lookupDelay ?? Duration.millis(100);
  const recording = {
    attempts: options.recordAttempts ?? 3,
    ...(options.recordRetryDelay === undefined ? {} : { retryDelay: options.recordRetryDelay }),
  };
  const produceHere = produceInProcess(media, clipper, options.tempRoot);
  const emptyFolder = (clipId: Id) => Effect.ignore(media.deletePrefix(mediaKeys.clipFolder(clipId)));
  const recordFailure = (clipId: Id, reason: string) =>
    commands.fail(clipId, { reason }, systemContext(clipId, "fail")).pipe(
      // The clip is gone or already has an outcome: there is nothing to tell anyone.
      Effect.catchTags({
        NotFound: (error) => Effect.logError("could not record the clip's failure", error),
        Rejected: (error) => Effect.logError("could not record the clip's failure", error),
      }),
    );

  return {
    /**
     * Is there a clip to render, and can it be? Waits for the read side to
     * show a clip that was requested a moment ago.
     */
    find: (clipId: Id) =>
      step({
        name: "find",
        success: Found,
        execute: Effect.gen(function* () {
          for (let attempt = 1; ; attempt++) {
            yield* readModels.caughtUp;
            const clip = yield* readModels.getClip(clipId);
            if (clip !== undefined) {
              if (clip.status !== "rendering") return { _tag: "Skip" as const };
              const job = yield* loadClipJob(readModels, clipId);
              return { _tag: "Render" as const, key: job.key };
            }
            if (attempt >= lookupAttempts) return yield* new CannotRender({ reason: "the clip was not found" });
            yield* Effect.sleep(lookupDelay);
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : Effect.as(Effect.logError("clip render failed", cause), { _tag: "Cannot" as const, reason: failureReason(cause) }),
          ),
          Effect.annotateLogs({ clipId }),
        ),
      }),

    /**
     * Sends the clip to the renderer, once it is this clip's turn. The job's
     * links are signed inside and are in nothing this stores.
     */
    askRenderer: (clipId: Id) =>
      step({
        name: "ask-renderer",
        success: Made,
        execute: Effect.gen(function* () {
          const job = yield* loadClipJob(readModels, clipId);
          // Nothing is signed or started until it is this clip's turn.
          const next = yield* Effect.suspend(() => askRenderer(media, renderer!)(job)).pipe(Semaphore.withPermit(slots));
          switch (next._tag) {
            case "Check": {
              const { duration, width, height, sizeBytes, renderSeconds, uploadSeconds } = next.result;
              return { _tag: "Rendered", result: { duration, width, height, sizeBytes, renderSeconds, uploadSeconds } } satisfies Made;
            }
            case "RenderHere":
              return { _tag: "RenderHere", why: next.why } satisfies Made;
            case "Fail":
              // What ffmpeg said goes to the log (signatures already removed), not into storage.
              return yield* new ClipRenderError({ message: next.message, ...(next.detail ? { detail: next.detail } : {}) });
          }
        }).pipe(Effect.catchCause(failedAs), Effect.annotateLogs({ clipId })),
      }),

    /** The renderer says it uploaded the clip. Is a file of that size in the bucket? */
    checkUpload: (clipId: Id, key: string, result: typeof Rendered.Type) =>
      step({
        name: "check-upload",
        success: Checked,
        execute: uploadedAsReported(media, clipId, key, result.sizeBytes).pipe(
          Effect.tap((checked) =>
            checked.ok
              ? Effect.logInfo(
                  `clip rendered by the renderer in ${result.renderSeconds ?? "?"} s and uploaded in ${result.uploadSeconds ?? "?"} s`,
                )
              : Effect.void,
          ),
          Effect.annotateLogs({ clipId }),
        ),
      }),

    /**
     * Makes the clip in this process, once it is its turn: signs the
     * originals' links, runs ffmpeg into a temporary file and uploads it.
     * `why` is why the renderer did not make it, for the log.
     */
    renderHere: (clipId: Id, why: string | undefined) =>
      step({
        name: "render-here",
        success: Made,
        execute: Effect.gen(function* () {
          if (why !== undefined) yield* Effect.logWarning(`${why}. Rendering in this process instead.`);
          const job = yield* loadClipJob(readModels, clipId);
          const { duration, width, height, sizeBytes } = yield* Effect.suspend(() => produceHere(job)).pipe(
            Semaphore.withPermit(slots),
          );
          return { _tag: "Rendered", result: { duration, width, height, sizeBytes } } satisfies Made;
        }).pipe(Effect.catchCause(failedAs), Effect.annotateLogs({ clipId })),
      }),

    /**
     * Records the finished clip. A clip that was deleted meanwhile, or that
     * already has an outcome, cannot take one: that is an answer, not a
     * failure. An event log that cannot be written is tried again, and then
     * fails the step so the run is parked with its file kept.
     */
    recordResult: (clipId: Id, key: string, result: typeof Rendered.Type) =>
      step({
        name: "record-result",
        success: Recorded,
        ...recording,
        execute: commands
          .complete(
            clipId,
            { file: key, duration: result.duration, sizeBytes: result.sizeBytes, width: result.width, height: result.height },
            systemContext(clipId, "complete"),
          )
          .pipe(
            Effect.as({ recorded: true }),
            Effect.catchTags({
              NotFound: (error) => Effect.succeed({ recorded: false, reason: failureReason(Cause.fail(error)) }),
              Rejected: (error) => Effect.succeed({ recorded: false, reason: failureReason(Cause.fail(error)) }),
            }),
            Effect.annotateLogs({ clipId }),
          ),
      }),

    /**
     * A clip that fails has no file. The renderer may have uploaded one
     * before its answer was lost, or the clip may have been deleted after
     * the upload, so whatever is in its folder goes.
     */
    cleanUp: (clipId: Id) => step({ name: "clean-up", success: Schema.Void, execute: emptyFolder(clipId) }),

    /** Records the failure, with a reason that is fit to show. */
    recordFailure: (clipId: Id, reason: string) =>
      step({
        name: "record-failure",
        success: Schema.Void,
        ...recording,
        execute: recordFailure(clipId, reason).pipe(Effect.annotateLogs({ clipId })),
      }),

    /** Not a step: what happens to the clip when an admin abandons its run. */
    abandoned: (clipId: Id) =>
      emptyFolder(clipId).pipe(
        Effect.andThen(recordFailure(clipId, ABANDONED)),
        Effect.catchCause((cause) => Effect.logError("could not record that the clip's render was abandoned", cause)),
        Effect.annotateLogs({ clipId }),
      ),
  };
};

// ---------------------------------------------------------------------------
// The workflow's body: which step follows which
// ---------------------------------------------------------------------------

const body = (steps: ReturnType<typeof makeSteps>, hasRenderer: boolean) =>
  Effect.fn(function* ({ clipId }: { readonly clipId: Id }) {
    // Runs when the run ends for good. Only an abandoned run ends in failure.
    yield* Workflow.addFinalizer((exit) => (Exit.isFailure(exit) ? steps.abandoned(clipId) : Effect.void));

    const found = yield* steps.find(clipId);
    if (found._tag === "Skip") return "skipped" as const;
    if (found._tag === "Cannot") {
      yield* steps.recordFailure(clipId, found.reason);
      return "failed" as const;
    }

    let made: Made = hasRenderer ? yield* steps.askRenderer(clipId) : { _tag: "RenderHere", why: "" };
    if (made._tag === "Rendered") {
      const checked = yield* steps.checkUpload(clipId, found.key, made.result);
      if (!checked.ok) made = { _tag: "RenderHere", why: checked.why ?? "the renderer's upload could not be checked" };
    }
    if (made._tag === "RenderHere") made = yield* steps.renderHere(clipId, made.why === "" ? undefined : made.why);

    let reason = made._tag === "Failed" ? made.reason : "";
    if (made._tag === "Rendered") {
      const recorded = yield* steps.recordResult(clipId, found.key, made.result);
      if (recorded.recorded) return "rendered" as const;
      reason = recorded.reason ?? "the finished clip could not be recorded";
    }
    yield* steps.cleanUp(clipId);
    yield* steps.recordFailure(clipId, reason);
    return "failed" as const;
  });

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

const clipRendering = (
  renderer: RendererConfig | undefined,
  options: ClipRenderingInProcessOptions,
): Layer.Layer<ClipRendering, never, ReadModels | MediaStore | Clipper | ClipCommands | WorkflowEngine> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const parts: Parts = {
        readModels: yield* ReadModels,
        media: yield* MediaStore,
        clipper: yield* Clipper,
        commands: yield* ClipCommands,
        ...(renderer === undefined ? {} : { renderer }),
      };
      const engine = yield* WorkflowEngine;
      const slots = yield* Semaphore.make(Math.max(1, options.concurrency ?? 1));
      const registered = ClipRenderWorkflow.toLayer(body(makeSteps(parts, options, slots), renderer !== undefined));
      const service = Layer.succeed(ClipRendering, {
        start: (clipId) =>
          // The contract takes any string, but only a real id names a clip
          // whose outcome can be recorded. Anything else is a caller's bug.
          Schema.is(Id)(clipId)
            ? ClipRenderWorkflow.execute({ clipId }, { discard: true }).pipe(
                Effect.provideService(WorkflowEngine, engine),
                Effect.asVoid,
                // The request is on the log, and the log is what starts runs
                // (`workflows/triggers.ts`): it will be started from there.
                Effect.catchCause((cause) => Effect.logError("could not start a clip's render", cause)),
                Effect.annotateLogs({ clipId }),
              )
            : Effect.logError(`cannot render a clip with the malformed id ${JSON.stringify(clipId)}`),
      });
      return Layer.merge(registered, service);
    }),
  );

/** `ClipRendering` that renders in this process. */
export const makeClipRenderingInProcess = (options: ClipRenderingInProcessOptions = {}) => clipRendering(undefined, options);

/** `ClipRendering` in this process, one clip at a time. */
export const ClipRenderingInProcess = makeClipRenderingInProcess();

/**
 * `ClipRendering` that sends each clip to the renderer at `renderer.url`, and
 * renders in this process when that does not work out.
 */
export const makeClipRenderingRemote = (renderer: RendererConfig, options: ClipRenderingInProcessOptions = {}) =>
  clipRendering(renderer, options);
