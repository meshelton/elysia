/**
 * The `Clipper` that runs the real ffmpeg: build the command, run it, then
 * ask ffprobe what came out. All the layout and timing maths is in `args.ts`.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { Clipper, ClipRenderError, type ClipperShape, type RenderResult } from "../services/Clipper.ts";
import { buildFfmpegArgs, defaultEncodeSettings, type EncodeSettings } from "./args.ts";

export interface ClipperFfmpegOptions {
  /** Program names or paths. The defaults are found on PATH. */
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  readonly settings?: EncodeSettings;
}

/** How many lines of a program's log are kept for the error. */
const TAIL_LINES = 30;

export interface ProgramResult {
  /** The exit code, or null if a signal ended the program. */
  readonly code: number | null;
  readonly stdout: string;
  /** The last lines of what the program wrote to stderr. */
  readonly tail: string;
}

/**
 * Runs a program to the end and reports how it went. A non-zero exit is not
 * a failure here; only being unable to start the program is.
 *
 * If the calling fiber is interrupted the program is killed, and the
 * interruption waits until it is really gone, so nothing is still writing
 * the output file when the caller cleans up.
 */
export const runProgram = (command: string, args: ReadonlyArray<string>): Effect.Effect<ProgramResult, ClipRenderError> =>
  Effect.callback<ProgramResult, ClipRenderError>((resume) => {
    const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let closed = false;
    let stdout = "";
    let unfinished = "";
    const lines: Array<string> = [];
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      const parts = (unfinished + chunk).split(/\r?\n/);
      unfinished = parts.pop() ?? "";
      lines.push(...parts);
      if (lines.length > TAIL_LINES) lines.splice(0, lines.length - TAIL_LINES);
    });
    child.once("error", (cause) => {
      closed = true;
      resume(Effect.fail(new ClipRenderError({ message: `could not run ${command}: ${cause.message}` })));
    });
    child.once("close", (code) => {
      closed = true;
      const tail = [...lines, unfinished].filter((line) => line.trim() !== "").slice(-TAIL_LINES);
      resume(Effect.succeed({ code, stdout, tail: tail.join("\n") }));
    });
    return Effect.promise(
      () =>
        new Promise<void>((done) => {
          if (closed) return done();
          child.once("close", () => done());
          child.kill("SIGKILL");
        }),
    );
  });

/** Removes the query string, which carries the signature, from every link in a text. */
export const redactLinks = (text: string): string => text.replace(/(https?:\/\/[^\s?"']+)\?[^\s"']*/gi, "$1?<redacted>");

/** The last line of a log tail that says something, for a one-line error message. */
export const lastLine = (tail: string): string | undefined =>
  tail
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line !== "");

/**
 * Reads the clip's length and picture size out of `ffprobe -print_format json
 * -show_format -show_streams`. An audio-only clip has a 0 x 0 picture.
 * Returns undefined if the output is not a usable description of a media file.
 */
export const parseProbe = (json: string): Omit<RenderResult, "sizeBytes"> | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  const probe = parsed as {
    format?: { duration?: string };
    streams?: ReadonlyArray<{ codec_type?: string; width?: number; height?: number }>;
  } | null;
  const duration = Number(probe?.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) return undefined;
  const video = probe?.streams?.find((stream) => stream.codec_type === "video");
  return { duration, width: video?.width ?? 0, height: video?.height ?? 0 };
};

export const makeClipperFfmpeg = (options: ClipperFfmpegOptions = {}): ClipperShape => {
  const ffmpeg = options.ffmpegPath ?? "ffmpeg";
  const ffprobe = options.ffprobePath ?? "ffprobe";
  const settings = options.settings ?? defaultEncodeSettings;

  return {
    render: (request) =>
      Effect.gen(function* () {
        const args = yield* Effect.try({
          try: () => buildFfmpegArgs(request, settings),
          catch: (cause) => new ClipRenderError({ message: cause instanceof Error ? cause.message : String(cause) }),
        });
        const encode = yield* runProgram(ffmpeg, args);
        if (encode.code !== 0) {
          // ffmpeg names its inputs when one fails, and the inputs are signed
          // links to originals. Keep the link's path, drop its signature.
          const tail = redactLinks(encode.tail);
          return yield* new ClipRenderError({
            message: `ffmpeg failed: ${lastLine(tail) ?? `exit code ${encode.code}`}`,
            detail: tail,
          });
        }

        const probe = yield* runProgram(ffprobe, [
          "-v",
          "error",
          "-print_format",
          "json",
          "-show_format",
          "-show_streams",
          request.outputPath,
        ]);
        const described = probe.code === 0 ? parseProbe(probe.stdout) : undefined;
        if (described === undefined) {
          return yield* new ClipRenderError({
            message: `could not read the rendered clip: ${lastLine(probe.tail) ?? `ffprobe exit code ${probe.code}`}`,
            detail: probe.tail,
          });
        }
        const { size } = yield* Effect.tryPromise({
          try: () => stat(request.outputPath),
          catch: (cause) => new ClipRenderError({ message: `could not read the rendered clip: ${String(cause)}` }),
        });
        return { ...described, sizeBytes: size };
      }),
  };
};

/** `Clipper` backed by the `ffmpeg` and `ffprobe` found on PATH. */
export const ClipperFfmpeg: Layer.Layer<Clipper> = Layer.succeed(Clipper, makeClipperFfmpeg());
