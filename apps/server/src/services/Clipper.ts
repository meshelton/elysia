/**
 * Cuts a clip from the full-quality originals with ffmpeg: jump to the In
 * point, place the cameras over the game, mix the chosen audio, and re-encode
 * to H.264 and AAC so the cut is frame-accurate and plays everywhere.
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class ClipRenderError extends Schema.TaggedError<ClipRenderError>()("ClipRenderError", {
  message: Schema.String,
  /** The tail of ffmpeg's output, for the log. */
  detail: Schema.optionalKey(Schema.String),
}) {}

export interface RenderInput {
  /** A URL or local path ffmpeg can open. */
  readonly source: string;
  /** Seconds this track is shifted against the session's timeline. */
  readonly offset: number;
}

export interface RenderRequest {
  /** In and out points on the session's timeline, in seconds. */
  readonly start: number;
  readonly end: number;
  /** The game picture, or absent for a cameras-only clip. */
  readonly game?: RenderInput & { readonly width: number; readonly height: number };
  /** Cameras over the game, placed in fractions of the frame (see `CamPlacement`). */
  readonly cams: ReadonlyArray<RenderInput & { readonly x: number; readonly y: number; readonly w: number }>;
  /** Tracks whose audio is mixed in. May include the game track. */
  readonly audio: ReadonlyArray<RenderInput>;
  /**
   * The frame for a clip with no game picture. Without it such a clip is
   * 1920x1080 at 30 frames a second.
   */
  readonly canvas?: { readonly width: number; readonly height: number; readonly fps: number };
  /** Where to write the MP4. */
  readonly outputPath: string;
}

export interface RenderResult {
  readonly duration: number;
  readonly width: number;
  readonly height: number;
  readonly sizeBytes: number;
}

export interface ClipperShape {
  readonly render: (request: RenderRequest) => Effect.Effect<RenderResult, ClipRenderError>;
}

export class Clipper extends Context.Service<Clipper, ClipperShape>()("SmashClips.Clipper") {}

/**
 * Starts rendering a requested clip and returns at once. When rendering
 * finishes it records the outcome with `ClipCommands.complete` or `fail`.
 * In production this is a durable workflow; in tests, a background fiber.
 */
export interface ClipRenderingShape {
  readonly start: (clipId: string) => Effect.Effect<void>;
  /**
   * Start again every clip that is still "rendering": after a crash or a
   * hard stop nothing else would ever finish or fail them. Run at start-up.
   */
  readonly resumeUnfinished: Effect.Effect<void>;
}

export class ClipRendering extends Context.Service<ClipRendering, ClipRenderingShape>()(
  "SmashClips.ClipRendering",
) {}
