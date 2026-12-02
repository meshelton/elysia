/**
 * What a clip render is asked for and what it reports. Plain data, shared by
 * the API (which builds the request) and the renderer (which runs it).
 */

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
