/**
 * Renders clips in the clip renderer (apps/renderer; in production a
 * DigitalOcean MicroVM that pauses when idle, DECISIONS.md D22 and D33), and
 * in this process when the renderer cannot do it.
 *
 * Everything around the encoding is `makeClipRendering`, shared with the
 * in-process renderer: one clip at a time, links signed only when a clip's
 * turn comes, every ending recorded on the clip, an uploaded file removed if
 * the clip cannot be recorded, unfinished clips picked up after a restart.
 *
 * What happens when the renderer does not simply succeed:
 *
 *   It cannot be reached, answers an error, or turns the job away
 *       -> the clip is rendered in this process instead.
 *   Its answer stops part-way (the connection drops, or goes quiet)
 *       -> the same. A lost answer says nothing about the clip, and the
 *          renderer stops its ffmpeg when its caller goes away, so rendering
 *          again here costs time only. Both write the same bucket key.
 *   It made the clip but could not upload it, or says it uploaded a file
 *       that is not in the bucket
 *       -> the same.
 *   ffmpeg fails on the clip there
 *       -> the clip fails, exactly as it would here. Rendering it again in
 *          this process would fail the same way.
 *   It is still working when the time limit runs out
 *       -> the clip fails as "took too long". A renderer that is alive and
 *          slow is not helped by starting over on a slower machine.
 *
 * The job carries links, and the call carries a token. Neither is logged:
 * what the client reports has passed through `redactLinks`, and the token is
 * only ever placed in a request header.
 */
import { JOB_VERSION, type RenderAnswer, type RenderJob } from "@smash-clips/clipper";
import type { AssembledTrack } from "@smash-clips/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { Clipper, ClipRendering, ClipRenderError } from "../services/Clipper.ts";
import { ClipCommands } from "../services/Commands.ts";
import { MediaStore, mediaKeys, type MediaStoreShape, type UploadLink } from "../services/MediaStore.ts";
import { ReadModels, type ClipRecord } from "../services/ReadModels.ts";
import {
  CannotRender,
  makeClipRendering,
  produceInProcess,
  renderTimeLimit,
  TOOK_TOO_LONG,
  toRenderRequest,
  tracksUsed,
  type ChosenTracks,
  type ClipRenderingInProcessOptions,
  type ProduceClip,
} from "./ClipRenderingInProcess.ts";
import { callRenderer, type CallRendererOptions, type RendererOutcome } from "./rendererClient.ts";

// ---------------------------------------------------------------------------
// Plain logic
// ---------------------------------------------------------------------------

/** The job for the renderer: the clip's request with a link for each track, and where to send the result. */
export const toRenderJob = (
  clip: Pick<ClipRecord, "id" | "start" | "end">,
  chosen: ChosenTracks,
  sourceOf: (track: AssembledTrack) => string,
  upload: UploadLink,
): RenderJob => {
  const { outputPath: _, ...request } = toRenderRequest(clip, chosen, sourceOf, "");
  return { version: JOB_VERSION, clipId: clip.id, request, upload: { url: upload.url, headers: upload.headers } };
};

/**
 * How long the job's links work: as long as the render may take, and a
 * minute over for the upload that ends it. They are made when the render
 * starts, so they need to outlive nothing else.
 */
export const linkSecondsFor = (clipSeconds: number): number =>
  Math.ceil(Duration.toSeconds(renderTimeLimit(clipSeconds))) + 60;

/** What to do with what the renderer said. */
export type NextStep =
  | { readonly _tag: "Check"; readonly result: RenderAnswer }
  | { readonly _tag: "Fail"; readonly message: string; readonly detail?: string }
  | { readonly _tag: "RenderHere"; readonly why: string };

export const nextStep = (outcome: RendererOutcome): NextStep => {
  switch (outcome._tag) {
    case "Rendered":
      return { _tag: "Check", result: outcome.result };
    case "ClipFailed":
      return { _tag: "Fail", message: outcome.message, ...(outcome.detail ? { detail: outcome.detail } : {}) };
    case "Unavailable":
      return {
        _tag: "RenderHere",
        why: `${outcome.stage === "before" ? "the renderer did not take the clip" : "the renderer's answer was lost"}: ${outcome.reason}`,
      };
  }
};

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

/** Where the renderer is and how patiently to call it. */
export type RendererConfig = Pick<
  CallRendererOptions,
  "url" | "token" | "connectTimeoutMs" | "stallTimeoutMs" | "attempts" | "retryDelayMs" | "fetch"
>;

/**
 * Produces a clip with the renderer, or with `fallback` when the renderer
 * cannot (see the rules at the top of the file).
 */
export const produceRemote =
  (media: MediaStoreShape, renderer: RendererConfig, fallback: ProduceClip): ProduceClip =>
  (job) => {
    const { clip, chosen, key } = job;
    const renderHere = (why: string) =>
      Effect.logWarning(`${why}. Rendering in this process instead.`).pipe(Effect.andThen(fallback(job)));

    const ask: Effect.Effect<RendererOutcome, CannotRender> = Effect.gen(function* () {
      const linkSeconds = linkSecondsFor(clip.end - clip.start);
      const sources = new Map<string, string>();
      for (const track of tracksUsed(chosen)) {
        sources.set(track.trackId, yield* media.urlFor(track.original, { expiresInSeconds: linkSeconds }));
      }
      const upload = yield* media.uploadUrlFor(key, { contentType: "video/mp4", expiresInSeconds: linkSeconds });
      const renderJob = toRenderJob(clip, chosen, (track) => sources.get(track.trackId)!, upload);
      return yield* Effect.tryPromise({
        // Interrupting this fiber aborts the call, which stops the render.
        try: (signal) => callRenderer({ ...renderer, job: renderJob, signal }),
        catch: (cause): RendererOutcome => ({
          _tag: "Unavailable",
          stage: "before",
          reason: cause instanceof Error ? cause.name : "the call failed",
        }),
      }).pipe(Effect.catch((outcome) => Effect.succeed(outcome)));
    }).pipe(
      // No link, no job: let the in-process renderer find out what is wrong with the store.
      Effect.catchTag("MediaStoreError", () =>
        Effect.succeed<RendererOutcome>({ _tag: "Unavailable", stage: "before", reason: "the job's links could not be made" }),
      ),
      Effect.timeoutOrElse({
        duration: renderTimeLimit(clip.end - clip.start),
        orElse: () => Effect.fail(new CannotRender({ reason: TOOK_TOO_LONG })),
      }),
    );

    return Effect.gen(function* () {
      const outcome = yield* ask;
      const step = nextStep(outcome);
      switch (step._tag) {
        case "Fail":
          return yield* new ClipRenderError({ message: step.message, ...(step.detail ? { detail: step.detail } : {}) });
        case "RenderHere":
          return yield* renderHere(step.why);
        case "Check": {
          // The renderer says it uploaded the clip. Look before recording it.
          const stored = yield* media.list(mediaKeys.clipFolder(clip.id)).pipe(
            Effect.map((objects) => objects.find((object) => object.key === key)),
            Effect.catchTag("MediaStoreError", () => Effect.succeed(undefined)),
          );
          const { duration, width, height, sizeBytes, renderSeconds, uploadSeconds } = step.result;
          if (stored?.sizeBytes !== sizeBytes) {
            return yield* renderHere(
              `the renderer reported a clip of ${sizeBytes} bytes, but the bucket has ${stored === undefined ? "none" : `one of ${stored.sizeBytes}`}`,
            );
          }
          yield* Effect.logInfo(`clip rendered by the renderer in ${renderSeconds} s and uploaded in ${uploadSeconds} s`);
          return { duration, width, height, sizeBytes };
        }
      }
    }).pipe(
      // A clip that fails has no file. The renderer may have uploaded one
      // before its answer was lost, so whatever is there goes.
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) ? Effect.void : Effect.ignore(media.deletePrefix(mediaKeys.clipFolder(clip.id))),
      ),
    );
  };

/**
 * `ClipRendering` that sends each clip to the renderer at `renderer.url`, and
 * renders in this process when that does not work out.
 */
export const makeClipRenderingRemote = (
  renderer: RendererConfig,
  options: ClipRenderingInProcessOptions = {},
): Layer.Layer<ClipRendering, never, ReadModels | MediaStore | Clipper | ClipCommands> =>
  Layer.effect(
    ClipRendering,
    Effect.gen(function* () {
      const readModels = yield* ReadModels;
      const media = yield* MediaStore;
      const clipper = yield* Clipper;
      const commands = yield* ClipCommands;
      const produce = produceRemote(media, renderer, produceInProcess(media, clipper, options.tempRoot));
      return yield* makeClipRendering({ readModels, media, commands, produce }, options);
    }),
  );
