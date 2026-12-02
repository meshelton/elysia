/**
 * Cuts a clip from the full-quality originals with ffmpeg: jump to the In
 * point, place the cameras over the game, mix the chosen audio, and re-encode
 * to H.264 and AAC so the cut is frame-accurate and plays everywhere.
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RenderRequest, RenderResult } from "@smash-clips/clipper";

export class ClipRenderError extends Schema.TaggedError<ClipRenderError>()("ClipRenderError", {
  message: Schema.String,
  /** The tail of ffmpeg's output, for the log. */
  detail: Schema.optionalKey(Schema.String),
}) {}

// The request and result are plain data shared with the renderer (packages/clipper).
export type { RenderInput, RenderRequest, RenderResult } from "@smash-clips/clipper";

export interface ClipperShape {
  readonly render: (request: RenderRequest) => Effect.Effect<RenderResult, ClipRenderError>;
}

export class Clipper extends Context.Service<Clipper, ClipperShape>()("SmashClips.Clipper") {}

/**
 * Starts rendering a requested clip and returns at once. When rendering
 * finishes it records the outcome with `ClipCommands.complete` or `fail`.
 *
 * It is a durable workflow keyed by the clip's id
 * (`clipper/ClipRenderWorkflow.ts`): starting the same clip twice is one
 * render, and a render the process died in the middle of goes on when the
 * server next starts, with nothing here to call.
 */
export interface ClipRenderingShape {
  readonly start: (clipId: string) => Effect.Effect<void>;
}

export class ClipRendering extends Context.Service<ClipRendering, ClipRenderingShape>()(
  "SmashClips.ClipRendering",
) {}
