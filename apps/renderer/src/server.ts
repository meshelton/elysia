/**
 * The renderer's HTTP server. In production it runs in a DigitalOcean MicroVM
 * that pauses when idle (docs/DECISIONS.md D22, D33).
 *
 *   GET  /health   -> { ok, cpus, busy }
 *   POST /render   -> renders one clip, uploads it, answers with its facts
 *
 * The job and the answer are described in packages/clipper/src/job.ts.
 *
 * Who may call: the MicroVM's endpoint checks the caller's token before a
 * request gets here. Run anywhere else, the server checks a token itself when
 * given one (`token`, from RENDER_TOKEN).
 *
 * A caller that sends `Accept: application/x-ndjson` gets a line of JSON
 * every few seconds while the render runs, and a last line with the result
 * or the error. The API always asks for this: the MicroVM's gateway cuts a
 * request that has been silent for 125 seconds. Without the header the answer
 * is one JSON object at the end.
 */
import {
  BadJob,
  parseJob,
  redactLinks,
  type RenderAnswer,
  type RenderFailureKind,
  type RenderJob,
  type RenderRequest,
  type RenderResult,
} from "@smash-clips/clipper";
import { timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { render as renderWithFfmpeg, RenderFailed } from "./ffmpeg.ts";
import type { RenderOptions } from "./ffmpeg.ts";
import { rewarm } from "./warm.ts";

export interface ServerOptions {
  /** Replaces the ffmpeg call, for tests. */
  readonly render?: (request: RenderRequest, options: RenderOptions) => Promise<RenderResult>;
  /**
   * When set, every request must carry `Authorization: Bearer <token>`.
   * Unset in the MicroVM, whose endpoint has already checked the caller.
   */
  readonly token?: string;
  /**
   * Also accept plain HTTP links and local paths as inputs, and a plain HTTP
   * upload link. Off by default: inputs and the upload must be HTTPS links.
   */
  readonly allowLocalSources?: boolean;
  /** Renders running at once before a new one is turned away with 503. Default 1. */
  readonly maxConcurrent?: number;
  /** Seconds between progress lines. */
  readonly progressEverySeconds?: number;
  readonly workDir?: string;
  /** A filler file to read again after each render (see warm.ts). */
  readonly warmFilePath?: string;
  /** Where the one-line log of each render goes. Defaults to the console. */
  readonly log?: (line: string) => void;
}

class UploadFailed extends Error {}
class Busy extends Error {}

/**
 * Sends a file with one HTTP PUT and a Content-Length, which is what a
 * presigned S3 link accepts (it refuses a chunked body).
 */
export const putFile = async (url: string, path: string, headers: Readonly<Record<string, string>> = {}): Promise<void> => {
  const { size } = await stat(path);
  const target = new URL(url);
  const request = (target.protocol === "https:" ? https : http).request(target, {
    method: "PUT",
    headers: { "content-type": "video/mp4", ...headers, "content-length": String(size) },
  });
  const response = new Promise<http.IncomingMessage>((resolve, reject) => {
    request.on("response", resolve);
    request.on("error", reject);
  });
  // A link that refuses the upload may answer and hang up before the whole
  // file is sent. The answer says why, so it is read before the send error.
  const sendError = await pipeline(createReadStream(path), request).then(
    () => undefined,
    (error: Error) => error,
  );
  const answer = await response.catch((error: Error) => {
    throw new UploadFailed(`the upload failed: ${(sendError ?? error).message}`);
  });
  let text = "";
  for await (const chunk of answer.setEncoding("utf8")) text += chunk;
  const status = answer.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    throw new UploadFailed(`the upload was refused with ${status}: ${text.slice(0, 500)}`);
  }
};

const readJson = async (request: http.IncomingMessage, limit = 1024 * 1024): Promise<unknown> => {
  let text = "";
  for await (const chunk of request.setEncoding("utf8")) {
    text += chunk;
    if (text.length > limit) throw new BadJob("the request is too large");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new BadJob("the request is not JSON");
  }
};

const seconds = (from: number) => Math.round((performance.now() - from) / 10) / 100;

interface Failure {
  readonly status: number;
  readonly body: { readonly error: string; readonly kind?: RenderFailureKind; readonly detail?: string };
}

/**
 * Maps a failure to a status and a body. Whatever is said passes through
 * `redactLinks`: error texts can quote the job's signed links.
 */
export const failure = (error: unknown): Failure => {
  const text = redactLinks(error instanceof Error ? error.message : String(error));
  if (error instanceof BadJob) return { status: 400, body: { error: text } };
  if (error instanceof Busy) return { status: 503, body: { error: text } };
  if (error instanceof RenderFailed) {
    return { status: 422, body: { error: text, kind: "render", detail: redactLinks(error.detail) } };
  }
  if (error instanceof UploadFailed) return { status: 502, body: { error: text, kind: "upload" } };
  return { status: 500, body: { error: text, kind: "internal" } };
};

/** True when the request carries the wanted bearer token. Compared in constant time. */
export const authorized = (header: string | undefined, token: string): boolean => {
  const given = Buffer.from(header ?? "");
  const wanted = Buffer.from(`Bearer ${token}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
};

export const makeServer = (options: ServerOptions = {}): http.Server => {
  const render = options.render ?? renderWithFfmpeg;
  const allowLocal = options.allowLocalSources ?? false;
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? 1);
  const progressEvery = (options.progressEverySeconds ?? 5) * 1000;
  const log = options.log ?? ((line: string) => console.log(line));
  let busy = 0;

  const work = async (job: RenderJob, onProgress: (s: number) => void, signal: AbortSignal): Promise<RenderAnswer> => {
    const dir = await mkdtemp(join(options.workDir ?? tmpdir(), "render-"));
    try {
      const outputPath = join(dir, "clip.mp4");
      const renderStart = performance.now();
      const result = await render({ ...job.request, outputPath }, { onProgress, signal });
      const renderSeconds = seconds(renderStart);
      const uploadStart = performance.now();
      await putFile(job.upload.url, outputPath, job.upload.headers);
      return { ...result, renderSeconds, uploadSeconds: seconds(uploadStart) };
    } finally {
      await rm(dir, { recursive: true, force: true });
      // Not awaited: the answer does not wait for it.
      if (options.warmFilePath) void rewarm(options.warmFilePath).catch(() => undefined);
    }
  };

  const json = (response: http.ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  };

  return http.createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://renderer").pathname;
    if (options.token !== undefined && !authorized(request.headers.authorization, options.token)) {
      return json(response, 401, { error: "a valid token is required" });
    }
    if (request.method === "GET" && path === "/health") {
      return json(response, 200, { ok: true, cpus: availableParallelism(), busy });
    }
    if (request.method !== "POST" || path !== "/render") {
      return json(response, 404, { error: "not found" });
    }

    const streaming = (request.headers.accept ?? "").includes("application/x-ndjson");
    // A caller that goes away stops its render.
    const abort = new AbortController();
    response.on("close", () => {
      if (!response.writableFinished) abort.abort();
    });

    void (async () => {
      let timer: NodeJS.Timeout | undefined;
      let name = "a clip";
      let counted = false;
      try {
        const job = parseJob(await readJson(request), { allowLocal });
        if (job.clipId) name = `clip ${job.clipId}`;
        if (busy >= maxConcurrent) throw new Busy("busy with another render");
        busy++;
        counted = true;
        log(`render of ${name} started`);
        let progress = 0;
        if (streaming) {
          response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
          response.write(JSON.stringify({ progress }) + "\n");
          timer = setInterval(() => response.write(JSON.stringify({ progress }) + "\n"), progressEvery);
        }
        const result = await work(job, (s) => (progress = s), abort.signal);
        clearInterval(timer);
        log(
          `render of ${name} done: ${result.duration.toFixed(2)} s of ${result.width}x${result.height}, ` +
            `${result.sizeBytes} bytes, rendered in ${result.renderSeconds} s, uploaded in ${result.uploadSeconds} s`,
        );
        if (streaming) response.end(JSON.stringify({ result }) + "\n");
        else json(response, 200, result);
      } catch (error) {
        clearInterval(timer);
        if (abort.signal.aborted) {
          log(`render of ${name} stopped: the caller went away`);
          return void response.destroy();
        }
        const { status, body } = failure(error);
        if (counted) log(`render of ${name} failed (${body.kind ?? "refused"}): ${body.error}`);
        if (response.headersSent) response.end(JSON.stringify(body) + "\n");
        else json(response, status, body);
      } finally {
        if (counted) busy--;
      }
    })();
  });
};
