/**
 * Thin wrappers around the `ffmpeg` and `ffprobe` programs.
 *
 * Both are run as child processes with an argument list (never a shell
 * string), so a path or label can not be read as a command.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { execFile } from "node:child_process";

/** ffmpeg or ffprobe could not be started, failed, or printed something unreadable. */
export class MediaToolError extends Schema.TaggedError<MediaToolError>()("MediaToolError", {
  tool: Schema.Literals(["ffmpeg", "ffprobe"]),
  message: Schema.String,
}) {}

const run = (
  tool: "ffmpeg" | "ffprobe",
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string } = {},
): Effect.Effect<string, MediaToolError> =>
  Effect.callback<string, MediaToolError>((resume) => {
    const child = execFile(
      tool,
      [...args],
      // Probe output for a long file's streams is small, but leave room.
      { cwd: options.cwd, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          // The end of stderr is where ffmpeg says what went wrong.
          const detail = String(stderr).trim().split("\n").slice(-6).join("\n");
          resume(Effect.fail(new MediaToolError({ tool, message: `${error.message}\n${detail}`.trim() })));
        } else {
          resume(Effect.succeed(String(stdout)));
        }
      },
    );
    // Interrupting the effect stops the encode instead of leaving it running.
    return Effect.sync(() => void child.kill());
  });

/**
 * Run ffmpeg. `-y` overwrites the output, so a retry after a half-written
 * file succeeds. `cwd` lets a filter refer to a file by a bare name.
 */
export const ffmpeg = (
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string } = {},
): Effect.Effect<void, MediaToolError> =>
  Effect.asVoid(run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args], options));

export interface VideoStreamInfo {
  readonly codec: string;
  readonly width: number;
  readonly height: number;
  /** Average frames per second, e.g. 30 or 29.97. */
  readonly fps: number;
}

export interface AudioStreamInfo {
  readonly codec: string;
  readonly channels: number;
}

export interface MediaInfo {
  /** Length of the file in seconds. */
  readonly duration: number;
  /** The first video stream, if there is one. */
  readonly video: VideoStreamInfo | undefined;
  readonly audio: ReadonlyArray<AudioStreamInfo>;
}

/** `"30000/1001"` as a number. Undefined for ffprobe's "unknown" (`0/0`). */
export const parseFrameRate = (value: string | undefined): number | undefined => {
  if (!value) return undefined;
  const [top, bottom = "1"] = value.split("/");
  const rate = Number(top) / Number(bottom);
  return Number.isFinite(rate) && rate > 0 ? rate : undefined;
};

/** The part of ffprobe's JSON this code reads. */
interface ProbeJson {
  readonly format?: { readonly duration?: string; readonly start_time?: string };
  readonly streams?: ReadonlyArray<{
    readonly codec_type?: string;
    readonly codec_name?: string;
    readonly width?: number;
    readonly height?: number;
    readonly avg_frame_rate?: string;
    readonly r_frame_rate?: string;
    readonly channels?: number;
  }>;
}

/** Timestamps at or past this many seconds are Unix time, not a position in a file: no recording starts 31 years in. */
const UNIX_SIZED_SECONDS = 1_000_000_000;

/**
 * A file's length from what ffprobe calls its duration and start time.
 *
 * For a fragmented MP4 whose timestamps are Unix time (a recorder that
 * stamps frames with the wall clock, as the relay's does), ffprobe reports
 * the *end* timestamp as the duration: a twelve-second file "lasts" 56
 * years. The length is then the end less the start. Any other file's
 * duration is already its length.
 */
export const lengthOf = (duration: number, startTime: number): number =>
  Number.isFinite(startTime) && startTime >= UNIX_SIZED_SECONDS && duration > startTime ? duration - startTime : duration;

/** Turn ffprobe's JSON into `MediaInfo`, or say what is missing. */
export const readProbe = (json: ProbeJson): MediaInfo | string => {
  const duration = lengthOf(Number(json.format?.duration), Number(json.format?.start_time));
  if (!Number.isFinite(duration)) return "no duration";
  const streams = json.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === "video");
  const fps = parseFrameRate(video?.avg_frame_rate) ?? parseFrameRate(video?.r_frame_rate);
  if (video && (video.width === undefined || video.height === undefined || fps === undefined)) {
    return "video stream without a size or frame rate";
  }
  return {
    duration,
    video: video
      ? { codec: video.codec_name ?? "unknown", width: video.width!, height: video.height!, fps: fps! }
      : undefined,
    audio: streams
      .filter((stream) => stream.codec_type === "audio")
      .map((stream) => ({ codec: stream.codec_name ?? "unknown", channels: stream.channels ?? 0 })),
  };
};

/** What a media file holds, as ffprobe reports it. */
export const probe = (path: string): Effect.Effect<MediaInfo, MediaToolError> =>
  run("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path]).pipe(
    Effect.flatMap((output) => {
      const fail = (message: string) =>
        Effect.fail(new MediaToolError({ tool: "ffprobe", message: `${path}: ${message}` }));
      let json: ProbeJson;
      try {
        json = JSON.parse(output) as ProbeJson;
      } catch {
        return fail("output is not JSON");
      }
      const info = readProbe(json);
      return typeof info === "string" ? fail(info) : Effect.succeed(info);
    }),
  );
