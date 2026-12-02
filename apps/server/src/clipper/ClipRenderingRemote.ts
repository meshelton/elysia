/**
 * Rendering a clip in the clip renderer (apps/renderer; in production a
 * DigitalOcean MicroVM that pauses when idle, DECISIONS.md D22 and D33).
 *
 * This file holds the two pieces of work that involve the renderer: asking
 * it (`askRenderer`) and looking in the bucket for what it says it uploaded
 * (`uploadedAsReported`). The workflow in `ClipRenderWorkflow.ts` runs them as
 * steps and decides what follows.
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
 * The job carries links, and the call carries a token. Neither is logged or
 * kept: the links are made inside `askRenderer` and never leave it, what the
 * client reports has passed through `redactLinks`, and the token is only
 * ever placed in a request header.
 */
import { JOB_VERSION, type RenderAnswer, type RenderJob } from "@smash-clips/clipper";
import type { AssembledTrack } from "@smash-clips/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { mediaKeys, type MediaStoreShape, type UploadLink } from "../services/MediaStore.ts";
import type { ClipRecord } from "../services/ReadModels.ts";
import {
  CannotRender,
  renderTimeLimit,
  TOOK_TOO_LONG,
  toRenderRequest,
  tracksUsed,
  type ChosenTracks,
  type ClipToProduce,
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

/**
 * Whether the bucket holds what the renderer says it uploaded. `why` is the
 * reason to render the clip here instead when it does not.
 */
export const compareUpload = (
  reportedBytes: number,
  storedBytes: number | undefined,
): { readonly ok: true } | { readonly ok: false; readonly why: string } =>
  storedBytes === reportedBytes
    ? { ok: true }
    : {
        ok: false,
        why: `the renderer reported a clip of ${reportedBytes} bytes, but the bucket has ${storedBytes === undefined ? "none" : `one of ${storedBytes}`}`,
      };

// ---------------------------------------------------------------------------
// The work
// ---------------------------------------------------------------------------

/** Where the renderer is and how patiently to call it. */
export type RendererConfig = Pick<
  CallRendererOptions,
  "url" | "token" | "connectTimeoutMs" | "stallTimeoutMs" | "attempts" | "retryDelayMs" | "fetch"
>;

/**
 * Sends one clip to the renderer and says what to do next. The links are
 * signed here, at the moment the render starts, and are in nothing this
 * returns. Fails only when the renderer is still working at the time limit.
 */
export const askRenderer =
  (media: MediaStoreShape, renderer: RendererConfig) =>
  ({ clip, chosen, key }: ClipToProduce): Effect.Effect<NextStep, CannotRender> =>
    Effect.gen(function* () {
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
      Effect.map(nextStep),
      Effect.timeoutOrElse({
        duration: renderTimeLimit(clip.end - clip.start),
        orElse: () => Effect.fail(new CannotRender({ reason: TOOK_TOO_LONG })),
      }),
    );

/**
 * The renderer says it uploaded the clip. Look before recording it. A store
 * that cannot be listed counts as "not there": the clip is then made here.
 */
export const uploadedAsReported = (media: MediaStoreShape, clipId: string, key: string, reportedBytes: number) =>
  media.list(mediaKeys.clipFolder(clipId)).pipe(
    Effect.map((objects) => objects.find((object) => object.key === key)?.sizeBytes),
    Effect.catchTag("MediaStoreError", () => Effect.succeed(undefined)),
    Effect.map((storedBytes) => compareUpload(reportedBytes, storedBytes)),
  );
