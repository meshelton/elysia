/**
 * The one place the renderer calls ffmpeg. The command is the site's own:
 * `buildFfmpegArgs` from packages/clipper, which the API process uses for its
 * in-process renders too, so a clip looks the same wherever it was made.
 * Only the running differs: here it is plain promises, with progress read
 * from ffmpeg as it goes.
 */
import {
  buildFfmpegArgs,
  defaultEncodeSettings,
  InvalidRenderRequest,
  lastLine,
  parseProbe,
  probeArgs,
  redactLinks,
  tailCollector,
  type EncodeSettings,
  type RenderRequest,
  type RenderResult,
} from "@smash-clips/clipper";
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";

export interface RenderOptions {
  readonly settings?: EncodeSettings;
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  /** Called with the seconds of output written so far. */
  readonly onProgress?: (seconds: number) => void;
  /** Stops ffmpeg when aborted. */
  readonly signal?: AbortSignal;
}

/**
 * The clip could not be made from this request: ffmpeg refused it or failed
 * on it. `detail` is the tail of ffmpeg's log, with link signatures removed.
 */
export class RenderFailed extends Error {
  override readonly name = "RenderFailed";
  readonly detail: string;
  constructor(message: string, detail = "") {
    super(message);
    this.detail = detail;
  }
}

/** Runs a program to the end, collecting its output and the tail of its log. */
const run = (
  program: string,
  args: ReadonlyArray<string>,
  onStdout?: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string; tail: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(program, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      ...(signal ? { signal, killSignal: "SIGKILL" as const } : {}),
    });
    let stdout = "";
    const log = tailCollector();
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (onStdout) onStdout(chunk);
      else stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => log.add(chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, tail: log.text() }));
  });

/**
 * The ffmpeg arguments for a request: the site's, plus `-progress pipe:1`,
 * which makes ffmpeg report how far it is on stdout and changes nothing in
 * the clip. Throws `RenderFailed` for a request no command can satisfy.
 */
export const renderArgs = (request: RenderRequest, settings: EncodeSettings = defaultEncodeSettings): Array<string> => {
  try {
    return ["-progress", "pipe:1", ...buildFfmpegArgs(request, settings)];
  } catch (error) {
    if (error instanceof InvalidRenderRequest) throw new RenderFailed(error.message);
    throw error;
  }
};

/** Renders the clip to `request.outputPath` and reports what came out. */
export const render = async (request: RenderRequest, options: RenderOptions = {}): Promise<RenderResult> => {
  const args = renderArgs(request, options.settings);
  const onProgress = options.onProgress;
  const encode = await run(
    options.ffmpegPath ?? "ffmpeg",
    args,
    (chunk) => {
      if (!onProgress) return;
      for (const match of chunk.matchAll(/^out_time_us=(\d+)$/gm)) onProgress(Number(match[1]) / 1e6);
    },
    options.signal,
  );
  if (encode.code !== 0) {
    // ffmpeg names its inputs when one fails, and the inputs are signed links.
    const tail = redactLinks(encode.tail);
    throw new RenderFailed(`ffmpeg failed: ${lastLine(tail) ?? `exit code ${encode.code}`}`, tail);
  }
  const probe = await run(options.ffprobePath ?? "ffprobe", probeArgs(request.outputPath));
  const described = probe.code === 0 ? parseProbe(probe.stdout) : undefined;
  if (described === undefined) {
    throw new RenderFailed(
      `could not read the rendered clip: ${lastLine(probe.tail) ?? `ffprobe exit code ${probe.code}`}`,
      probe.tail,
    );
  }
  return { ...described, sizeBytes: (await stat(request.outputPath)).size };
};
