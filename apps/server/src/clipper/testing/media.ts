/**
 * Test support for the clipper: small generated videos and tones, and ways
 * to look at what a rendered clip really contains (a pixel of a frame, the
 * loudness of a frequency). Everything is made by ffmpeg's built-in sources,
 * so no media files live in the repository.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const QUIET = ["-hide_banner", "-nostdin", "-y", "-loglevel", "error"];

export type Rgb = readonly [number, number, number];

/** Six colours that stay far apart after video compression. */
export const timelineColours: ReadonlyArray<Rgb> = [
  [255, 0, 0],
  [0, 255, 0],
  [0, 0, 255],
  [255, 255, 0],
  [255, 0, 255],
  [0, 255, 255],
];

const hex = ([r, g, b]: Rgb) => `0x${[r, g, b].map((part) => part.toString(16).padStart(2, "0")).join("")}`;

export interface VideoSpec {
  readonly width: number;
  readonly height: number;
  /** One colour per second of video, so a frame's colour tells its time. */
  readonly colours: ReadonlyArray<Rgb>;
  readonly fps?: number;
  /** Adds a sound track holding a steady tone of this frequency. */
  readonly toneHz?: number;
  readonly sampleRate?: number;
}

/**
 * Writes an H.264 MP4 whose picture is a solid colour that changes every
 * second. The whole file has a single keyframe (at the start), so a cut that
 * snapped to keyframes would always show the first colour.
 */
export const makeVideo = async (path: string, spec: VideoSpec): Promise<void> => {
  const fps = spec.fps ?? 30;
  const parts = spec.colours.map((colour, i) => `color=c=${hex(colour)}:s=${spec.width}x${spec.height}:r=${fps}:d=1[v${i}]`);
  const joined = `${spec.colours.map((_, i) => `[v${i}]`).join("")}concat=n=${spec.colours.length}:v=1:a=0[v]`;
  const tone =
    spec.toneHz === undefined
      ? []
      : [`sine=frequency=${spec.toneHz}:sample_rate=${spec.sampleRate ?? 48000}:duration=${spec.colours.length}[a]`];
  await exec("ffmpeg", [
    ...QUIET,
    "-filter_complex",
    [...parts, joined, ...tone].join(";"),
    "-map",
    "[v]",
    ...(spec.toneHz === undefined ? [] : ["-map", "[a]", "-c:a", "aac"]),
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-g",
    "100000",
    "-pix_fmt",
    "yuv420p",
    path,
  ]);
};

/** Writes a sound-only file (as a microphone track is) holding a steady tone. */
export const makeTone = async (
  path: string,
  spec: { readonly hz: number; readonly seconds: number; readonly sampleRate?: number },
): Promise<void> => {
  await exec("ffmpeg", [
    ...QUIET,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${spec.hz}:sample_rate=${spec.sampleRate ?? 48000}:duration=${spec.seconds}`,
    "-c:a",
    "aac",
    path,
  ]);
};

export interface Frame {
  readonly width: number;
  readonly height: number;
  readonly at: (x: number, y: number) => Rgb;
}

/** Decodes frame number `n` (0 is the first) of a video of known size. */
export const frame = async (path: string, n: number, size: { readonly width: number; readonly height: number }): Promise<Frame> => {
  const { stdout } = await exec(
    "ffmpeg",
    [...QUIET, "-i", path, "-vf", `select=eq(n\\,${n})`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
  );
  if (stdout.length !== size.width * size.height * 3) {
    throw new Error(`frame ${n} of ${path}: got ${stdout.length} bytes, not a ${size.width}x${size.height} picture`);
  }
  return {
    ...size,
    at: (x, y) => {
      const i = (y * size.width + x) * 3;
      return [stdout[i]!, stdout[i + 1]!, stdout[i + 2]!];
    },
  };
};

/** True when two colours are the same but for what compression does to them. */
export const sameColour = (a: Rgb, b: Rgb, tolerance = 48): boolean =>
  Math.abs(a[0] - b[0]) <= tolerance && Math.abs(a[1] - b[1]) <= tolerance && Math.abs(a[2] - b[2]) <= tolerance;

export const PCM_RATE = 8000;

/** The file's sound as mono samples between -1 and 1, at `PCM_RATE` per second. */
export const samples = async (path: string): Promise<Float32Array> => {
  const { stdout } = await exec(
    "ffmpeg",
    [...QUIET, "-i", path, "-vn", "-ac", "1", "-ar", String(PCM_RATE), "-f", "f32le", "pipe:1"],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
  );
  return new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.length - (stdout.length % 4)));
};

/**
 * How strongly one frequency is present between two times: about the tone's
 * amplitude (0 to 1) if it is there, near 0 if it is not. (A single-bin
 * Fourier sum; the frequencies used in tests are far apart.)
 */
export const toneLevel = (pcm: Float32Array, hz: number, fromSeconds = 0, toSeconds = Infinity): number => {
  const from = Math.max(0, Math.floor(fromSeconds * PCM_RATE));
  const to = Math.min(pcm.length, Math.floor(toSeconds * PCM_RATE));
  let re = 0;
  let im = 0;
  for (let i = from; i < to; i++) {
    const angle = (2 * Math.PI * hz * i) / PCM_RATE;
    re += pcm[i]! * Math.cos(angle);
    im += pcm[i]! * Math.sin(angle);
  }
  return to > from ? (2 * Math.hypot(re, im)) / (to - from) : 0;
};

export interface Probed {
  readonly duration: number;
  readonly streams: ReadonlyArray<{
    readonly codec_type: string;
    readonly codec_name: string;
    readonly width?: number;
    readonly height?: number;
    readonly nb_frames?: string;
    readonly r_frame_rate?: string;
  }>;
}

/** What ffprobe says about a file, read independently of the clipper's own probe. */
export const probe = async (path: string): Promise<Probed> => {
  const { stdout } = await exec("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path]);
  const parsed = JSON.parse(stdout) as { format: { duration: string }; streams: Probed["streams"] };
  return { duration: Number(parsed.format.duration), streams: parsed.streams };
};
