/**
 * The one place ffmpeg is called. `render` takes a value shaped like the
 * server's `RenderRequest` (apps/server/src/services/Clipper.ts) and returns
 * its `RenderResult`, so the real argument builder can replace `buildArgs`
 * without touching the HTTP server.
 *
 * `buildArgs` here is a simple command written for the MicroVM proof: the game
 * picture scaled to the frame at 60 frames a second, cameras laid over it, the
 * audio tracks mixed, H.264 and AAC in an MP4.
 */
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";

/** Same shape as the server's `RenderInput`. */
export interface RenderInput {
  /** A URL or local path ffmpeg can open. */
  readonly source: string;
  /** Seconds this track is shifted against the session's timeline. */
  readonly offset: number;
}

/** Same shape as the server's `RenderRequest`. */
export interface RenderRequest {
  readonly start: number;
  readonly end: number;
  readonly game?: RenderInput & { readonly width: number; readonly height: number };
  readonly cams: ReadonlyArray<RenderInput & { readonly x: number; readonly y: number; readonly w: number }>;
  readonly audio: ReadonlyArray<RenderInput>;
  readonly outputPath: string;
}

/** Same shape as the server's `RenderResult`. */
export interface RenderResult {
  readonly duration: number;
  readonly width: number;
  readonly height: number;
  readonly sizeBytes: number;
}

export interface RenderOptions {
  /** x264 preset. Defaults to `veryfast`. */
  readonly preset?: string;
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  /** Called with the seconds of output written so far. */
  readonly onProgress?: (seconds: number) => void;
  readonly signal?: AbortSignal;
}

export class RenderFailed extends Error {
  readonly detail: string;
  constructor(message: string, detail: string) {
    super(message);
    this.name = "RenderFailed";
    this.detail = detail;
  }
}

const FRAME_RATE = 60;
const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/**
 * A source starting `lavfi:` is one of ffmpeg's generated test sources, e.g.
 * `lavfi:testsrc2=s=1920x1080:r=60`. The proof and the tests use it; the HTTP
 * server only lets it through when told to (see `allowLocalSources`).
 */
export const LAVFI = "lavfi:";

const inputArgs = (input: RenderInput, start: number, duration: number): string[] =>
  input.source.startsWith(LAVFI)
    ? ["-f", "lavfi", "-t", String(duration), "-i", input.source.slice(LAVFI.length)]
    : ["-ss", String(Math.max(0, start - input.offset)), "-t", String(duration), "-i", input.source];

/** The proof's ffmpeg arguments for a request. Pure, so it can be tested without ffmpeg. */
export const buildArgs = (request: RenderRequest, options: Pick<RenderOptions, "preset"> = {}): string[] => {
  const duration = request.end - request.start;
  if (!(duration > 0)) throw new RenderFailed("The clip's end must be after its start", "");
  const width = even(request.game?.width ?? 1920);
  const height = even(request.game?.height ?? 1080);

  const args: string[] = ["-hide_banner", "-nostdin", "-nostats", "-progress", "pipe:1", "-y"];
  const index = new Map<string, number>();
  let inputs = 0;
  /** Opens an input once per source and offset, and returns its number. */
  const open = (input: RenderInput): number => {
    const key = `${input.offset}\n${input.source}`;
    const seen = index.get(key);
    if (seen !== undefined) return seen;
    args.push(...inputArgs(input, request.start, duration));
    index.set(key, inputs);
    return inputs++;
  };

  const filters: string[] = [];
  if (request.game) {
    const g = open(request.game);
    filters.push(
      `[${g}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=${FRAME_RATE},setsar=1[v0]`,
    );
  } else {
    filters.push(`color=c=black:s=${width}x${height}:r=${FRAME_RATE}:d=${duration}[v0]`);
  }
  request.cams.forEach((cam, i) => {
    const c = open(cam);
    filters.push(`[${c}:v]scale=${even(cam.w * width)}:-2[c${i}]`);
    filters.push(
      `[v${i}][c${i}]overlay=${Math.round(cam.x * width)}:${Math.round(cam.y * height)}:eof_action=pass[v${i + 1}]`,
    );
  });
  const video = `[v${request.cams.length}]`;

  let audio: string | undefined;
  if (request.audio.length === 1) {
    audio = `${open(request.audio[0]!)}:a`;
  } else if (request.audio.length > 1) {
    const labels = request.audio.map((a) => `[${open(a)}:a]`).join("");
    filters.push(`${labels}amix=inputs=${request.audio.length}:normalize=0[a]`);
    audio = "[a]";
  }

  args.push("-filter_complex", filters.join(";"), "-map", video);
  if (audio) args.push("-map", audio, "-c:a", "aac", "-b:a", "160k", "-ar", "48000");
  else args.push("-an");
  args.push(
    "-c:v", "libx264",
    "-preset", options.preset ?? "veryfast",
    "-crf", "20",
    "-pix_fmt", "yuv420p",
    "-t", String(duration),
    "-movflags", "+faststart",
    request.outputPath,
  );
  return args;
};

const tail = (text: string, max = 2000) => (text.length > max ? text.slice(-max) : text);

/** Runs a program to the end, collecting its output. */
const run = (
  program: string,
  args: string[],
  onStdout?: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], signal });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (onStdout) onStdout(chunk);
      else stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = tail(stderr + chunk, 8000);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });

/** Duration, picture size and file size of a finished clip. */
export const probe = async (path: string, ffprobePath = "ffprobe"): Promise<RenderResult> => {
  const { code, stdout, stderr } = await run(ffprobePath, [
    "-v", "error",
    "-select_streams", "v:0",
    "-show_entries", "stream=width,height:format=duration",
    "-of", "json",
    path,
  ]);
  if (code !== 0) throw new RenderFailed("ffprobe could not read the clip", tail(stderr));
  const info = JSON.parse(stdout) as {
    streams?: Array<{ width?: number; height?: number }>;
    format?: { duration?: string };
  };
  const stream = info.streams?.[0];
  const duration = Number(info.format?.duration);
  if (!stream?.width || !stream.height || !Number.isFinite(duration)) {
    throw new RenderFailed("The clip has no video stream", tail(stdout));
  }
  return { duration, width: stream.width, height: stream.height, sizeBytes: (await stat(path)).size };
};

/** Renders the clip to `request.outputPath`. */
export const render = async (request: RenderRequest, options: RenderOptions = {}): Promise<RenderResult> => {
  const args = buildArgs(request, options);
  const onProgress = options.onProgress;
  const { code, stderr } = await run(
    options.ffmpegPath ?? "ffmpeg",
    args,
    (chunk) => {
      if (!onProgress) return;
      for (const match of chunk.matchAll(/^out_time_us=(\d+)$/gm)) onProgress(Number(match[1]) / 1e6);
    },
    options.signal,
  );
  if (code !== 0) throw new RenderFailed(`ffmpeg exited with ${code}`, tail(stderr));
  return probe(request.outputPath, options.ffprobePath);
};
