/**
 * The `Clipper` that runs the real ffmpeg: build the command, run it, then
 * ask ffprobe what came out. The layout and timing maths, and the reading of
 * ffprobe's answer, are in packages/clipper, which the renderer uses too.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import {
  buildFfmpegArgs,
  defaultEncodeSettings,
  lastLine,
  parseProbe,
  probeArgs,
  redactLinks,
  tailCollector,
  type EncodeSettings,
} from "@smash-clips/clipper";
import { Clipper, ClipRenderError, type ClipperShape } from "../services/Clipper.ts";

export interface ClipperFfmpegOptions {
  /** Program names or paths. The defaults are found on PATH. */
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  readonly settings?: EncodeSettings;
}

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
    const log = tailCollector();
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => log.add(chunk));
    child.once("error", (cause) => {
      closed = true;
      resume(Effect.fail(new ClipRenderError({ message: `could not run ${command}: ${cause.message}` })));
    });
    child.once("close", (code) => {
      closed = true;
      resume(Effect.succeed({ code, stdout, tail: log.text() }));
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

        const probe = yield* runProgram(ffprobe, probeArgs(request.outputPath));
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
