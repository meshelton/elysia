/**
 * The typed face of the vision library: one detector per feed.
 *
 *   const detector = await createDetector("test-pattern", {});
 *   detector.wants;                               // what to feed it
 *   const seen = await detector.pushVideo(frame); // Observation[]
 *   const heard = await detector.pushAudio(chunk);
 *   const last = await detector.close();
 *
 * A detector is the game module's (looked up by module id in the Rust
 * registry). A feed's picture and sound go in, in order; observations come
 * out. What `kind` and `data` mean is the module's business, not this
 * package's.
 */
import { loadAddon } from "./native.ts";
import type { NativeFeed } from "./native.ts";

/** Packed rows, no padding. `gray8` is ffmpeg's `gray`. */
export type PixelFormat = "gray8" | "rgb24" | "rgba";

export const bytesPerPixel = (format: PixelFormat): number => (format === "gray8" ? 1 : format === "rgb24" ? 3 : 4);

export interface Frame {
  /** Exactly `width * height * bytesPerPixel(format)` bytes. A Buffer is a Uint8Array. */
  readonly data: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly format: PixelFormat;
  /** Seconds on the feed's own timeline. */
  readonly at: number;
}

/** A run of mono sound. Runs follow one another without gaps unless `at` says otherwise. */
export interface AudioChunk {
  /** Signed 16-bit samples, one channel (what `@livekit/rtc-node` and ffmpeg's `s16le` give). */
  readonly samples: Int16Array;
  /** Samples per second. */
  readonly sampleRate: number;
  /** The time of the first sample, in seconds on the feed's own timeline. */
  readonly at: number;
}

/** A part of the picture, as fractions (0 to 1) of its width and height. */
export interface Region {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface VideoWants {
  /** Frames per second of feed time. */
  readonly fps: number;
  /** The size frames are scaled to. */
  readonly width: number;
  readonly height: number;
  readonly format: PixelFormat;
  /** Cut this part out of the picture first; `null` is the whole picture. */
  readonly region: Region | null;
}

export interface AudioWants {
  /** Mono, at this many samples per second. */
  readonly sampleRate: number;
}

/** What a detector asked to be fed. At least one of the two is set. */
export interface Wants {
  readonly video: VideoWants | null;
  readonly audio: AudioWants | null;
}

/**
 * What a detector saw or heard: the seam with the game module. The caller
 * adds the session, feed and run ids.
 */
export interface Observation {
  readonly kind: string;
  /** Seconds on the feed's own timeline. */
  readonly at: number;
  readonly data: Readonly<Record<string, unknown>>;
}

export type VisionErrorCode =
  /** The detector refused its options, a frame or a run of sound. */
  | "DETECTOR"
  /** The detector panicked, on this push or an earlier one. Make a new one. */
  | "PANICKED"
  /** Too many pushes are waiting. Await each push, or drop frames. */
  | "BUSY"
  /** The detector was closed. */
  | "CLOSED"
  /** Anything else the addon reported. */
  | "NATIVE";

export class VisionError extends Error {
  readonly code: VisionErrorCode;
  constructor(code: VisionErrorCode, message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "VisionError";
    this.code = code;
  }
}

const codes = new Set<string>(["DETECTOR", "PANICKED", "BUSY", "CLOSED"]);

const toVisionError = (error: unknown): VisionError => {
  if (error instanceof VisionError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  return new VisionError(typeof code === "string" && codes.has(code) ? (code as VisionErrorCode) : "NATIVE", message, error);
};

export interface DetectorSettings {
  /**
   * How many pushes may wait behind the one being worked on before another
   * is refused with `BUSY`. Defaults to 4. This bounds the memory a slow
   * detector can hold: at most `maxQueued + 1` frames.
   */
  readonly maxQueued?: number;
}

export interface Detector {
  readonly moduleId: string;
  /** The media this detector asked for. Whoever feeds it converts the feed to this. */
  readonly wants: Wants;
  /**
   * Hands the next frame to the detector and resolves with what it saw. The
   * frame's bytes are copied once, so `frame.data` is yours again as soon as
   * this returns.
   */
  pushVideo(frame: Frame): Promise<Observation[]>;
  /**
   * The same without the copy: the detector reads `frame.data` in place, on
   * another thread. Until the promise settles you must not write to that
   * memory, and must not transfer or detach its ArrayBuffer; doing so is
   * undefined behaviour in native code, not an exception. Use it only for a
   * buffer you own and await, as `analyzeRecording` does.
   */
  pushVideoBorrowed(frame: Frame): Promise<Observation[]>;
  /**
   * Hands the next run of sound to the detector and resolves with what it
   * heard. The samples are copied once (sound is small), so the array is
   * yours again as soon as this returns.
   */
  pushAudio(chunk: AudioChunk): Promise<Observation[]>;
  /**
   * Ends the feed: waits for everything already pushed, then resolves with
   * anything the detector still had pending. Safe to call twice.
   */
  close(): Promise<Observation[]>;
}

/**
 * Makes a detector for one feed. `options` is the module's own configuration
 * for this feed, as a JSON-compatible object.
 *
 * Throws `VisionAddonMissing` if the addon has not been built, and
 * `VisionError` (`DETECTOR`) for an unknown module or bad options.
 */
export const createDetector = async (
  moduleId: string,
  options: Readonly<Record<string, unknown>> = {},
  settings: DetectorSettings = {},
): Promise<Detector> => {
  const addon = loadAddon();
  let feed: NativeFeed;
  let wants: Wants;
  try {
    const created = await addon.detectorCreate(moduleId, JSON.stringify(options), settings.maxQueued ?? 0);
    feed = created.feed;
    wants = JSON.parse(created.wants) as Wants;
  } catch (error) {
    throw toVisionError(error);
  }

  const inFlight = new Set<Promise<unknown>>();
  let closing: Promise<Observation[]> | undefined;

  const send = (call: () => Promise<string>): Promise<Observation[]> => {
    if (closing) return Promise.reject(new VisionError("CLOSED", "the detector is closed"));
    let answer: Promise<string>;
    try {
      answer = call();
    } catch (error) {
      // Bad arguments are thrown before any work starts.
      return Promise.reject(toVisionError(error));
    }
    const result = answer.then(
      (json) => JSON.parse(json) as Observation[],
      (error) => {
        throw toVisionError(error);
      },
    );
    const tracked = result.catch(() => undefined).finally(() => inFlight.delete(tracked));
    inFlight.add(tracked);
    return result;
  };

  const video = (frame: Frame, borrow: boolean) =>
    send(() => addon.detectorPushVideo(feed, frame.data, frame.width, frame.height, frame.format, frame.at, borrow));

  return {
    moduleId,
    wants,
    pushVideo: (frame) => video(frame, false),
    pushVideoBorrowed: (frame) => video(frame, true),
    pushAudio: (chunk) =>
      send(() => {
        const { samples } = chunk;
        // The same memory seen as bytes; the addon copies it.
        const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
        return addon.detectorPushAudio(feed, bytes, chunk.sampleRate, chunk.at);
      }),
    close: () => {
      closing ??= (async () => {
        await Promise.all(inFlight);
        try {
          return JSON.parse(await addon.detectorClose(feed)) as Observation[];
        } catch (error) {
          throw toVisionError(error);
        }
      })();
      return closing;
    },
  };
};

/** The module ids that have a detector in this build of the addon. */
export const detectorIds = (): Promise<string[]> => loadAddon().detectorIds();
