/**
 * Renders clips inside the server process, each in a background fiber.
 * Tests and local development use this, and it is the fallback in production
 * (DECISIONS.md D22, D33). `start` returns at once; the outcome is recorded
 * later with `ClipCommands.complete` or `ClipCommands.fail`.
 *
 * The decisions (which tracks, which file name, what to tell the user when
 * it goes wrong) are the plain functions at the top. The Effect code below
 * them only fetches, runs and records.
 *
 * Everything around the encoding itself (finding the clip, taking turns,
 * recording the outcome, picking up after a restart) is `makeClipRendering`,
 * which the remote renderer (`ClipRenderingRemote.ts`) uses too. The two
 * differ only in the step that turns a clip into an uploaded file.
 */
import { Id, type AssembledTrack, type ClipLayout } from "@smash-clips/core";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Clipper,
  ClipRendering,
  type ClipperShape,
  type ClipRenderError,
  type ClipRenderingShape,
  type RenderRequest,
  type RenderResult,
} from "../services/Clipper.ts";
import { ClipCommands, type ClipCommandsShape, type CommandContext } from "../services/Commands.ts";
import { MediaStore, mediaKeys, type MediaStoreError, type MediaStoreShape } from "../services/MediaStore.ts";
import { ReadModels, type ClipRecord, type ReadModelsShape } from "../services/ReadModels.ts";

// ---------------------------------------------------------------------------
// Plain logic
// ---------------------------------------------------------------------------

/**
 * A clip title as a file name: lower-case letters, digits and dashes only,
 * at most 60 characters. Safe in a bucket key, a URL and a download header.
 */
export const fileNameFor = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 60)
    .replace(/-+$/, "") || "clip";

/** The tracks a layout asks for, found in the session. */
export interface ChosenTracks {
  readonly game?: AssembledTrack & { readonly width: number; readonly height: number };
  readonly cams: ReadonlyArray<{ readonly track: AssembledTrack; readonly x: number; readonly y: number; readonly w: number }>;
  readonly audio: ReadonlyArray<AssembledTrack>;
  /**
   * For a clip with no game picture: the frame to put the cameras on, taken
   * from the session's game track so the clip matches the rest of the night.
   */
  readonly canvas?: { readonly width: number; readonly height: number; readonly fps: number };
}

/**
 * Looks up every track id of the layout among the session's tracks.
 * Returns the reason as a string when the clip cannot be made.
 */
export const chooseTracks = (layout: ClipLayout, tracks: ReadonlyArray<AssembledTrack>): ChosenTracks | string => {
  const byId = new Map(tracks.map((track) => [track.trackId, track]));
  const missing = [layout.gameTrackId, ...layout.cams.map((cam) => cam.trackId), ...layout.audioTrackIds].find(
    (id) => id !== undefined && !byId.has(id),
  );
  if (missing !== undefined) return `track ${missing} is not in the session`;

  const gameTrack = layout.gameTrackId === undefined ? undefined : byId.get(layout.gameTrackId)!;
  if (gameTrack !== undefined && (gameTrack.width === undefined || gameTrack.height === undefined)) {
    // The clip's frame is the game picture's size, so it has to be known.
    return `track ${gameTrack.trackId} has no picture size, so it cannot be the game picture`;
  }
  const sessionGame = tracks.find((t) => t.kind === "game" && t.width !== undefined && t.height !== undefined);
  return {
    ...(gameTrack === undefined ? {} : { game: { ...gameTrack, width: gameTrack.width!, height: gameTrack.height! } }),
    ...(gameTrack === undefined && sessionGame !== undefined
      ? { canvas: { width: sessionGame.width!, height: sessionGame.height!, fps: sessionGame.fps ?? 30 } }
      : {}),
    cams: layout.cams.map((cam) => ({ track: byId.get(cam.trackId)!, x: cam.x, y: cam.y, w: cam.w })),
    // A chosen track that recorded no sound adds nothing to the mix; asking
    // ffmpeg for its audio would fail the whole clip.
    audio: layout.audioTrackIds.map((id) => byId.get(id)!).filter((track) => track.hasAudio),
  };
};

/** The request for the clipper, given a way to turn a track into something ffmpeg can open. */
export const toRenderRequest = (
  clip: Pick<ClipRecord, "start" | "end">,
  chosen: ChosenTracks,
  sourceOf: (track: AssembledTrack) => string,
  outputPath: string,
): RenderRequest => {
  const input = (track: AssembledTrack) => ({ source: sourceOf(track), offset: track.offset });
  return {
    start: clip.start,
    end: clip.end,
    ...(chosen.game === undefined
      ? {}
      : { game: { ...input(chosen.game), width: chosen.game.width, height: chosen.game.height } }),
    cams: chosen.cams.map((cam) => ({ ...input(cam.track), x: cam.x, y: cam.y, w: cam.w })),
    audio: chosen.audio.map(input),
    ...(chosen.canvas === undefined ? {} : { canvas: chosen.canvas }),
    outputPath,
  };
};

/** A failure with a reason that is already fit to show. */
export class CannotRender extends Schema.TaggedError<CannotRender>()("CannotRender", { reason: Schema.String }) {}

const MAX_REASON = 300;

/**
 * The short reason recorded on the clip for whatever ended the render.
 *
 * It is shown to members, and to anyone with the link when the clip is
 * public, so it never carries an underlying error's own text: those can hold
 * bucket keys, signed links, SQL or host names. The detail is in the server
 * log, next to the clip's id.
 */
export const failureReason = (cause: Cause.Cause<unknown>): string => {
  if (Cause.hasInterruptsOnly(cause)) return "rendering was interrupted";
  const error = Option.getOrUndefined(Cause.findErrorOption(cause)) as
    | { readonly _tag?: string; readonly reason?: unknown }
    | undefined;
  switch (error?._tag) {
    // Our own wording, written to be shown.
    case "CannotRender": {
      const reason = String(error.reason);
      return reason.length > MAX_REASON ? `${reason.slice(0, MAX_REASON - 1)}…` : reason;
    }
    case "ClipRenderError":
      return "the video could not be encoded";
    case "MediaStoreError":
      return "a recording could not be read from, or the clip could not be saved to, storage";
    case "ReadModelError":
      return "the clip's details could not be loaded";
    // The three ways `ClipCommands.complete` can fail.
    case "NotFound":
      return "the clip was deleted while it was rendering";
    case "Rejected":
    case "EventStoreError":
      return "the finished clip could not be recorded";
    default:
      return "unexpected error while rendering";
  }
};

/**
 * The longest a render and its upload may take before it is given up on:
 * generous for the slowest server, but finite, so one stuck render cannot
 * hold up every clip after it.
 */
export const renderTimeLimit = (clipSeconds: number): Duration.Duration =>
  Duration.seconds(Math.max(300, clipSeconds * 30));

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

/** Every track a clip reads from, each once (the game track is often both picture and sound). */
export const tracksUsed = (chosen: ChosenTracks): ReadonlyArray<AssembledTrack> => [
  ...new Map(
    [...(chosen.game ? [chosen.game] : []), ...chosen.cams.map((cam) => cam.track), ...chosen.audio].map(
      (track) => [track.trackId, track] as const,
    ),
  ).values(),
];

/** A clip whose turn has come: what to cut, from which tracks, and where the file goes. */
export interface ClipToProduce {
  readonly clip: ClipRecord;
  readonly chosen: ChosenTracks;
  /** The bucket key the finished MP4 must end up under. */
  readonly key: string;
}

/**
 * Turns a clip into a file in the bucket under `key`, and reports what the
 * file is. It runs while the clip holds its turn, signs whatever links it
 * needs then (they expire, and a clip can wait a long time in the queue), and
 * sets its own time limit.
 */
export type ProduceClip = (
  job: ClipToProduce,
) => Effect.Effect<RenderResult, CannotRender | ClipRenderError | MediaStoreError>;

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
}

export interface ClipRenderingInProcessOptions extends ClipRenderingOptions {
  /** Where temporary files go. Default: the system's temporary directory. */
  readonly tempRoot?: string;
}

const system = (clipId: string, step: string): CommandContext => ({
  cause: { _tag: "System" },
  // A second render of the same clip must not record a second outcome.
  idempotencyKey: `clip-rendering:${clipId}:${step}`,
});

/**
 * Produces a clip in this process: sign the originals' links, run ffmpeg into
 * a temporary file, upload it. The temporary file goes whatever happens.
 */
export const produceInProcess =
  (media: MediaStoreShape, clipper: ClipperShape, tempRoot: string = tmpdir()): ProduceClip =>
  ({ clip, chosen, key }) =>
    Effect.acquireUseRelease(
      Effect.promise(() => mkdtemp(join(tempRoot, "clip-"))),
      (directory) =>
        Effect.gen(function* () {
          const sources = new Map<string, string>();
          for (const track of tracksUsed(chosen)) sources.set(track.trackId, yield* media.urlFor(track.original));
          const outputPath = join(directory, "clip.mp4");
          const request = toRenderRequest(clip, chosen, (track) => sources.get(track.trackId)!, outputPath);
          const result = yield* clipper.render(request);
          yield* media.putFile(key, outputPath, { contentType: "video/mp4" });
          return result;
        }),
      (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
    ).pipe(
      Effect.timeoutOrElse({
        duration: renderTimeLimit(clip.end - clip.start),
        orElse: () => Effect.fail(new CannotRender({ reason: TOOK_TOO_LONG })),
      }),
    );

/** The reason recorded when a render runs past `renderTimeLimit`. */
export const TOOK_TOO_LONG = "rendering took too long and was stopped";

/**
 * Clip rendering around a `produce` step: find the clip, wait for a turn,
 * produce the file, record the outcome. Must be run inside the layer that
 * owns the renders (its scope is where their fibers live).
 */
export const makeClipRendering = (
  parts: {
    readonly readModels: ReadModelsShape;
    readonly media: MediaStoreShape;
    readonly commands: ClipCommandsShape;
    readonly produce: ProduceClip;
  },
  options: ClipRenderingOptions = {},
): Effect.Effect<ClipRenderingShape, never, Scope.Scope> =>
    Effect.gen(function* () {
      const { readModels, media, commands, produce } = parts;
      // Renders belong to the layer, not to the request that started them:
      // they outlive the request, and stop when the server shuts down.
      const scope = yield* Effect.scope;
      const slots = yield* Semaphore.make(Math.max(1, options.concurrency ?? 1));
      const lookupAttempts = Math.max(1, options.lookupAttempts ?? 20);
      const lookupDelay = options.lookupDelay ?? Duration.millis(100);

      const findClip = (clipId: Id) =>
        Effect.gen(function* () {
          for (let attempt = 1; ; attempt++) {
            // The request was recorded a moment ago; let the read side see it.
            yield* readModels.caughtUp;
            const clip = yield* readModels.getClip(clipId);
            if (clip !== undefined) return clip;
            if (attempt >= lookupAttempts) return yield* new CannotRender({ reason: "the clip was not found" });
            yield* Effect.sleep(lookupDelay);
          }
        });

      const renderAndUpload = (clipId: Id) =>
        Effect.gen(function* () {
          const clip = yield* findClip(clipId);
          const session = yield* readModels.getSession(clip.sessionId);
          if (session === undefined) return yield* new CannotRender({ reason: "the clip's session was not found" });
          const chosen = chooseTracks(clip.layout, session.tracks);
          if (typeof chosen === "string") return yield* new CannotRender({ reason: chosen });

          const key = mediaKeys.clip(clipId, fileNameFor(clip.title));
          // Nothing is signed or started until it is this clip's turn.
          const rendered = yield* Effect.suspend(() => produce({ clip, chosen, key })).pipe(Semaphore.withPermit(slots));

          yield* commands.complete(
            clipId,
            {
              file: key,
              duration: rendered.duration,
              sizeBytes: rendered.sizeBytes,
              width: rendered.width,
              height: rendered.height,
            },
            system(clipId, "complete"),
          ).pipe(
            // The clip was deleted while it rendered, or could not be
            // recorded: nothing will ever point at the file just uploaded.
            Effect.tapError(() => Effect.ignore(media.deletePrefix(mediaKeys.clipFolder(clipId)))),
          );
        });

      /** One whole render. Never fails: every ending is recorded on the clip, or logged. */
      const job = (clipId: Id) =>
        renderAndUpload(clipId).pipe(
          // onExit also runs when the fiber is interrupted (the server is
          // shutting down), so the clip is not left "rendering" for ever.
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) return Effect.void;
            return Effect.logError("clip render failed", exit.cause).pipe(
              Effect.andThen(commands.fail(clipId, { reason: failureReason(exit.cause) }, system(clipId, "fail"))),
              Effect.catchCause((cause) => Effect.logError("could not record the clip's failure", cause)),
            );
          }),
          Effect.catchCause(() => Effect.void),
          Effect.annotateLogs({ clipId }),
        );

      const rendering: ClipRenderingShape = {
        // After a crash or a hard stop, clips whose render died with the
        // process are still "rendering". Render them again: the outcome is
        // recorded under the same key, so one that had in fact finished is
        // left as it is.
        resumeUnfinished: readModels.listClipsWithStatus("rendering").pipe(
          Effect.flatMap((clips) =>
            Effect.forEach(clips, (clip) => Effect.forkIn(job(clip.id), scope), { discard: true }),
          ),
          Effect.catchCause((cause) => Effect.logError("could not look for unfinished clips", cause)),
        ),
        start: (clipId) =>
          // The contract takes any string, but only a real id names a clip
          // whose outcome can be recorded. Anything else is a caller's bug.
          Schema.is(Id)(clipId)
            ? Effect.asVoid(Effect.forkIn(job(clipId), scope))
            : Effect.logError(`cannot render a clip with the malformed id ${JSON.stringify(clipId)}`),
      };
      return rendering;
    });

export const makeClipRenderingInProcess = (
  options: ClipRenderingInProcessOptions = {},
): Layer.Layer<ClipRendering, never, ReadModels | MediaStore | Clipper | ClipCommands> =>
  Layer.effect(
    ClipRendering,
    Effect.gen(function* () {
      const readModels = yield* ReadModels;
      const media = yield* MediaStore;
      const clipper = yield* Clipper;
      const commands = yield* ClipCommands;
      return yield* makeClipRendering(
        { readModels, media, commands, produce: produceInProcess(media, clipper, options.tempRoot) },
        options,
      );
    }),
  );

/** `ClipRendering` in this process, one clip at a time. */
export const ClipRenderingInProcess = makeClipRenderingInProcess();
