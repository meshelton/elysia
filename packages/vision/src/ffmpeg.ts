/**
 * A recording's frames and sound, read with ffmpeg.
 *
 * `readFrames` runs one ffmpeg that decodes the source, keeps `fps` frames a
 * second, optionally cuts out a region and scales, and writes raw pixels to a
 * pipe. `readAudio` runs one that decodes the sound, mixes it down to one
 * channel at the asked sample rate and writes raw 16-bit samples. This side
 * cuts each pipe into frames, or into runs of sound of a fixed length.
 *
 * - **Times.** Frame `i` is at `start + i / fps` seconds, and sample `n` at
 *   `start + n / sampleRate`. Both are counted from time 0 of what ffmpeg
 *   read, even when the recording's first picture or first sound comes a
 *   little later: the `fps` filter is told `start_time=0` ("assume the first
 *   PTS should be the given value") and `aresample` is told `first_pts=0`
 *   with `async=1`, which pads a late start and any gap with silence
 *   (ffmpeg's filter and resampler documentation). Each output frame is the
 *   source picture nearest its time.
 * - **Back-pressure.** Media is produced only as fast as it is consumed: the
 *   pipe is read only when the consumer asks for the next item, a full pipe
 *   blocks ffmpeg, and nothing is queued here beyond one stream chunk.
 * - **One buffer.** Every frame is delivered in the same memory, and so is
 *   every run of sound, so an item's data is valid only until the next one
 *   is asked for. The bytes are copied once, from the stream's chunks into
 *   that buffer.
 * - **Cancelling.** Abort the signal, or stop iterating (`break`, `return`):
 *   either way ffmpeg is killed before the generator finishes.
 * - **Errors.** A source that cannot be opened, a recording without the
 *   stream asked for, a failing ffmpeg and video that ends inside a frame all
 *   throw `FfmpegFailed` with ffmpeg's own words.
 */
import { spawn } from "node:child_process";
import { bytesPerPixel } from "./detector.ts";
import type { AudioChunk, Frame, PixelFormat, Region } from "./detector.ts";

/** What both readers need to know about the recording. */
export interface RecordingSource {
  /** A local path or an http(s) link, such as a presigned link to the bucket. */
  readonly source: string;
  /** Seconds into the recording to start at. Defaults to 0. */
  readonly start?: number;
  /** Seconds into the recording to stop at. Defaults to the end. */
  readonly end?: number;
  /** Decoder and filter threads for ffmpeg. Defaults to ffmpeg's choice (all cores). */
  readonly threads?: number;
  readonly signal?: AbortSignal;
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
}

export interface FrameSource extends RecordingSource {
  /** Frames to keep per second of recording. */
  readonly fps: number;
  /** Defaults to `rgb24`. */
  readonly format?: PixelFormat;
  /** A part of the picture, as fractions of its size, cut out before scaling. Needs `scale`. */
  readonly region?: Region | null;
  /** The size frames are delivered at. Defaults to the source's. */
  readonly scale?: { readonly width: number; readonly height: number };
}

export interface AudioSource extends RecordingSource {
  /** Samples per second to deliver, one channel. */
  readonly sampleRate: number;
  /** The length of each run of sound delivered. Defaults to a tenth of a second. */
  readonly chunkSeconds?: number;
}

export class FfmpegFailed extends Error {
  /** The end of ffmpeg's error output. */
  readonly detail: string;
  readonly exitCode: number | null;
  constructor(message: string, detail: string, exitCode: number | null = null) {
    super(detail ? `${message}: ${detail}` : message);
    this.name = "FfmpegFailed";
    this.detail = detail;
    this.exitCode = exitCode;
  }
}

const isLink = (source: string) => /^https?:\/\//i.test(source);

const positiveInt = (name: string, value: number) => {
  if (!Number.isInteger(value) || value <= 0) throw new RangeError(`${name} must be a whole number above 0, got ${value}`);
};

const lastLines = (text: string, max = 1500) => text.trim().slice(-max);

/** Runs a command to the end and returns what it printed. */
const run = (command: string, args: ReadonlyArray<string>, signal?: AbortSignal) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], signal });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });

export interface Probe {
  readonly width: number;
  readonly height: number;
  /** Seconds, when the container says. */
  readonly duration?: number;
}

/** The first video stream's size, and the recording's length, from ffprobe. */
export const probe = async (
  source: string,
  options: Pick<RecordingSource, "ffprobePath" | "signal"> = {},
): Promise<Probe> => {
  const command = options.ffprobePath ?? "ffprobe";
  let result;
  try {
    result = await run(
      command,
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "json", source],
      options.signal,
    );
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    throw new FfmpegFailed(`Could not run ${command}`, error instanceof Error ? error.message : String(error));
  }
  if (result.code !== 0) throw new FfmpegFailed("ffprobe could not read the recording", lastLines(result.stderr), result.code);
  const parsed = JSON.parse(result.stdout) as {
    streams?: Array<{ width?: number; height?: number }>;
    format?: { duration?: string };
  };
  const stream = parsed.streams?.[0];
  if (!stream?.width || !stream.height) throw new FfmpegFailed("The recording has no video", "");
  const duration = Number(parsed.format?.duration);
  return { width: stream.width, height: stream.height, ...(Number.isFinite(duration) ? { duration } : {}) };
};

/** The arguments both readers start with, up to and including the input. */
const inputArgs = (options: RecordingSource): string[] => {
  const start = options.start ?? 0;
  if (!(start >= 0)) throw new RangeError(`start must be 0 or more, got ${start}`);
  if (options.end !== undefined && !(options.end > start)) throw new RangeError("end must be after start");
  if (options.threads !== undefined) positiveInt("threads", options.threads);
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    ...(options.threads !== undefined ? ["-threads", String(options.threads)] : []),
    // Before -i these seek the input and limit how much of it is read.
    ...(start > 0 ? ["-ss", String(start)] : []),
    ...(options.end !== undefined ? ["-t", String(options.end - start)] : []),
    // A dropped connection to the bucket is retried, not treated as the end.
    ...(isLink(options.source) ? ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5"] : []),
    "-i",
    options.source,
  ];
};

/** The ffmpeg arguments for reading frames. Pure, so it is tested without ffmpeg. */
export const frameArgs = (options: FrameSource): string[] => {
  if (!(options.fps > 0) || !Number.isFinite(options.fps)) throw new RangeError(`fps must be above 0, got ${options.fps}`);
  const input = inputArgs(options);

  const filters = [`fps=fps=${options.fps}:start_time=0`];
  if (options.region) {
    const { x, y, width, height } = options.region;
    const inside = [x, y, width, height].every((n) => n >= 0 && n <= 1) && width > 0 && height > 0 && x + width <= 1 + 1e-9 && y + height <= 1 + 1e-9;
    if (!inside) throw new RangeError("region must be fractions from 0 to 1 that lie inside the picture");
    if (!options.scale) throw new RangeError("region needs scale: say what size the cut-out is delivered at");
    // iw and ih are the source's width and height, so the same fractions
    // work for a 720p and a 1080p recording.
    filters.push(`crop=iw*${width}:ih*${height}:iw*${x}:ih*${y}`);
  }
  if (options.scale) {
    positiveInt("scale.width", options.scale.width);
    positiveInt("scale.height", options.scale.height);
    // "area" averages the source pixels under each output pixel, which keeps
    // small text and thin HUD lines from flickering when scaling down.
    filters.push(`scale=${options.scale.width}:${options.scale.height}:flags=area`);
  }

  const format = options.format ?? "rgb24";
  return [
    ...input,
    "-map",
    "0:v:0",
    "-an",
    "-sn",
    "-dn",
    "-vf",
    filters.join(","),
    ...(options.threads !== undefined ? ["-filter_threads", String(options.threads)] : []),
    "-pix_fmt",
    format === "gray8" ? "gray" : format,
    "-f",
    "rawvideo",
    "pipe:1",
  ];
};

/** The ffmpeg arguments for reading sound. Pure, so it is tested without ffmpeg. */
export const audioArgs = (options: AudioSource): string[] => {
  positiveInt("sampleRate", options.sampleRate);
  return [
    ...inputArgs(options),
    "-map",
    "0:a:0",
    "-vn",
    "-sn",
    "-dn",
    "-af",
    `aresample=${options.sampleRate}:async=1:first_pts=0`,
    "-ac",
    "1",
    "-f",
    // The machine's own byte order, which is what an Int16Array holds.
    "s16le",
    "pipe:1",
  ];
};

/**
 * Runs ffmpeg and cuts what it writes into items of `itemBytes`, each
 * delivered in the same memory (`into`). The last item may be short when
 * `allowShortEnd` says so; its length is yielded.
 */
async function* pipeItems(
  options: RecordingSource,
  args: ReadonlyArray<string>,
  into: Uint8Array,
  allowShortEnd: boolean,
): AsyncGenerator<number, void, void> {
  const signal = options.signal;
  const itemBytes = into.length;
  const command = options.ffmpegPath ?? "ffmpeg";
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-4000);
  });
  let spawnError: Error | undefined;
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("error", (error) => {
      spawnError = error;
      resolve({ code: null, signal: null });
    });
    child.on("close", (code, killedBy) => resolve({ code, signal: killedBy }));
  });
  const kill = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  signal?.addEventListener("abort", kill, { once: true });

  let filled = 0;
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      let offset = 0;
      while (offset < chunk.length) {
        const take = Math.min(itemBytes - filled, chunk.length - offset);
        into.set(chunk.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === itemBytes) {
          filled = 0;
          yield itemBytes;
          signal?.throwIfAborted();
        }
      }
    }
    const exit = await closed;
    signal?.throwIfAborted();
    if (spawnError) throw new FfmpegFailed(`Could not run ${command}`, spawnError.message);
    if (exit.code !== 0) {
      throw new FfmpegFailed(
        exit.signal ? `ffmpeg was killed (${exit.signal})` : `ffmpeg failed (exit ${exit.code})`,
        lastLines(stderr),
        exit.code,
      );
    }
    if (filled !== 0) {
      if (!allowShortEnd) {
        throw new FfmpegFailed(`ffmpeg's output ended ${filled} bytes into a ${itemBytes}-byte frame`, lastLines(stderr), exit.code);
      }
      yield filled;
    }
  } finally {
    signal?.removeEventListener("abort", kill);
    kill();
    await closed;
  }
}

/**
 * The recording's frames, in order. See the top of this file for what is
 * promised about times, memory, cancelling and errors.
 */
export async function* readFrames(options: FrameSource): AsyncGenerator<Frame, void, void> {
  const args = frameArgs(options);
  const format: PixelFormat = options.format ?? "rgb24";
  options.signal?.throwIfAborted();

  const size = options.scale ?? (await probe(options.source, options));
  const start = options.start ?? 0;
  // One buffer for every frame: the consumer is done with a frame before it
  // asks for the next.
  const data = new Uint8Array(size.width * size.height * bytesPerPixel(format));
  let index = 0;
  for await (const _ of pipeItems(options, args, data, false)) {
    yield { data, width: size.width, height: size.height, format, at: start + index / options.fps };
    index += 1;
  }
}

/**
 * The recording's sound, in order, as runs of `chunkSeconds` (the last one
 * may be shorter). See the top of this file for what is promised.
 */
export async function* readAudio(options: AudioSource): AsyncGenerator<AudioChunk, void, void> {
  const args = audioArgs(options);
  const chunkSeconds = options.chunkSeconds ?? 0.1;
  const chunkSamples = Math.round(chunkSeconds * options.sampleRate);
  positiveInt("chunkSeconds * sampleRate", chunkSamples);
  options.signal?.throwIfAborted();

  const start = options.start ?? 0;
  // An Int16Array's own memory, so its samples are aligned whatever the
  // stream's chunks looked like.
  const samples = new Int16Array(chunkSamples);
  const bytes = new Uint8Array(samples.buffer);
  let delivered = 0;
  for await (const length of pipeItems(options, args, bytes, true)) {
    const count = Math.floor(length / 2);
    if (count === 0) continue;
    yield {
      samples: count === chunkSamples ? samples : samples.subarray(0, count),
      sampleRate: options.sampleRate,
      at: start + delivered / options.sampleRate,
    };
    delivered += count;
  }
}
