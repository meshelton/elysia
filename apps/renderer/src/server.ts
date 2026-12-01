/**
 * The renderer's HTTP server, for a DigitalOcean MicroVM.
 *
 *   GET  /health   -> { ok, cpus, busy }
 *   POST /render   -> renders one clip, uploads it, answers with its facts
 *
 * The MicroVM's endpoint checks the caller's token before a request gets
 * here, so this server does no authentication of its own.
 *
 * A caller that sends `Accept: application/x-ndjson` gets one line of JSON
 * every few seconds while the render runs (`{"progress": seconds}`) and a last
 * line with `{"result": ...}` or `{"error": ...}`. Without it the answer is
 * one JSON object at the end.
 */
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { LAVFI, render as renderWithFfmpeg, RenderFailed } from "./ffmpeg.ts";
import type { RenderOptions, RenderRequest, RenderResult } from "./ffmpeg.ts";
import { rewarm } from "./warm.ts";

/** What `POST /render` takes. */
export interface RenderCall {
  /** The clip to cut: a `RenderRequest` without `outputPath`, which the server chooses. */
  readonly request: Omit<RenderRequest, "outputPath">;
  /** Where the MP4 goes: an HTTP PUT, normally to a presigned link. */
  readonly upload: { readonly url: string; readonly headers?: Record<string, string> };
  /** x264 preset, for measurements. */
  readonly preset?: string;
}

/** What `POST /render` answers. */
export interface RenderAnswer extends RenderResult {
  readonly renderSeconds: number;
  readonly uploadSeconds: number;
}

export interface ServerOptions {
  /** Replaces the ffmpeg call. The real clipper goes here. */
  readonly render?: (request: RenderRequest, options: RenderOptions) => Promise<RenderResult>;
  /**
   * Also accept local paths and `lavfi:` test sources as inputs, and plain
   * HTTP links. Off by default: inputs and the upload must be HTTPS links.
   */
  readonly allowLocalSources?: boolean;
  /** Seconds between progress lines. */
  readonly progressEverySeconds?: number;
  readonly workDir?: string;
  /** A filler file to read again after each render (see warm.ts). */
  readonly warmFilePath?: string;
}

class BadRequest extends Error {}
class UploadFailed extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const number = (value: unknown, name: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new BadRequest(`${name} must be a number`);
  return value;
};

/** Checks a request body and returns it typed, or throws `BadRequest`. */
export const parseCall = (body: unknown, allowLocal: boolean): RenderCall => {
  if (!isRecord(body) || !isRecord(body.request) || !isRecord(body.upload)) {
    throw new BadRequest("Expected { request, upload }");
  }
  const link = (value: unknown, name: string): string => {
    if (typeof value !== "string" || value === "") throw new BadRequest(`${name} must be a link`);
    if (!allowLocal && !value.startsWith("https://")) throw new BadRequest(`${name} must be an https link`);
    if (value.startsWith("-")) throw new BadRequest(`${name} must be a link`);
    return value;
  };
  const input = (value: unknown, name: string) => {
    if (!isRecord(value)) throw new BadRequest(`${name} must be an object`);
    return { source: link(value.source, `${name}.source`), offset: number(value.offset, `${name}.offset`) };
  };
  const list = (value: unknown, name: string): unknown[] => {
    if (!Array.isArray(value)) throw new BadRequest(`${name} must be a list`);
    return value;
  };

  const r = body.request;
  const start = number(r.start, "request.start");
  const end = number(r.end, "request.end");
  if (!(end > start)) throw new BadRequest("request.end must be after request.start");
  const game = isRecord(r.game)
    ? {
        ...input(r.game, "request.game"),
        width: number(r.game.width, "request.game.width"),
        height: number(r.game.height, "request.game.height"),
      }
    : undefined;
  const cams = list(r.cams, "request.cams").map((cam, i) => {
    const name = `request.cams[${i}]`;
    const base = input(cam, name);
    const c = cam as Record<string, unknown>;
    return { ...base, x: number(c.x, `${name}.x`), y: number(c.y, `${name}.y`), w: number(c.w, `${name}.w`) };
  });
  const audio = list(r.audio, "request.audio").map((a, i) => input(a, `request.audio[${i}]`));
  if (!game && cams.length === 0) throw new BadRequest("A clip needs a game picture or a camera");

  const uploadUrl = body.upload.url;
  if (typeof uploadUrl !== "string" || !/^https?:\/\//.test(uploadUrl)) {
    throw new BadRequest("upload.url must be a link");
  }
  if (!allowLocal && !uploadUrl.startsWith("https://")) throw new BadRequest("upload.url must be an https link");
  const headers: Record<string, string> = {};
  if (body.upload.headers !== undefined) {
    if (!isRecord(body.upload.headers)) throw new BadRequest("upload.headers must be an object");
    for (const [key, value] of Object.entries(body.upload.headers)) {
      if (typeof value !== "string") throw new BadRequest("upload.headers values must be strings");
      headers[key] = value;
    }
  }
  if (body.preset !== undefined && (typeof body.preset !== "string" || !/^[a-z]+$/.test(body.preset))) {
    throw new BadRequest("preset must be an x264 preset name");
  }
  return {
    request: { start, end, ...(game ? { game } : {}), cams, audio },
    upload: { url: uploadUrl, headers },
    ...(typeof body.preset === "string" ? { preset: body.preset } : {}),
  };
};

/**
 * Sends a file with one HTTP PUT and a Content-Length, which is what a
 * presigned S3 link accepts (it refuses a chunked body).
 */
export const putFile = async (url: string, path: string, headers: Record<string, string> = {}): Promise<void> => {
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
    throw new UploadFailed(`The upload failed: ${(sendError ?? error).message}`);
  });
  let text = "";
  for await (const chunk of answer.setEncoding("utf8")) text += chunk;
  const status = answer.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    throw new UploadFailed(`The upload was refused with ${status}: ${text.slice(0, 500)}`);
  }
};

const readJson = async (request: http.IncomingMessage, limit = 1024 * 1024): Promise<unknown> => {
  let text = "";
  for await (const chunk of request.setEncoding("utf8")) {
    text += chunk;
    if (text.length > limit) throw new BadRequest("The request is too large");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequest("The request is not JSON");
  }
};

const seconds = (from: number) => Math.round((performance.now() - from) / 10) / 100;

/** Maps a failure to a status and a body. */
const failure = (error: unknown): { status: number; body: { error: string; detail?: string } } => {
  if (error instanceof BadRequest) return { status: 400, body: { error: error.message } };
  if (error instanceof RenderFailed) return { status: 422, body: { error: error.message, detail: error.detail } };
  if (error instanceof UploadFailed) return { status: 502, body: { error: error.message } };
  return { status: 500, body: { error: error instanceof Error ? error.message : String(error) } };
};

export const makeServer = (options: ServerOptions = {}): http.Server => {
  const render = options.render ?? renderWithFfmpeg;
  const allowLocal = options.allowLocalSources ?? false;
  const progressEvery = (options.progressEverySeconds ?? 5) * 1000;
  let busy = 0;

  const work = async (call: RenderCall, onProgress: (s: number) => void, signal: AbortSignal): Promise<RenderAnswer> => {
    if (!allowLocal) {
      const sources = [call.request.game, ...call.request.cams, ...call.request.audio];
      if (sources.some((s) => s?.source.startsWith(LAVFI))) throw new BadRequest("Test sources are not allowed");
    }
    const dir = await mkdtemp(join(options.workDir ?? tmpdir(), "render-"));
    try {
      const outputPath = join(dir, "clip.mp4");
      const renderStart = performance.now();
      const result = await render({ ...call.request, outputPath }, {
        onProgress,
        signal,
        ...(call.preset ? { preset: call.preset } : {}),
      });
      const renderSeconds = seconds(renderStart);
      const uploadStart = performance.now();
      await putFile(call.upload.url, outputPath, call.upload.headers);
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
    if (request.method === "GET" && path === "/health") {
      return json(response, 200, { ok: true, cpus: availableParallelism(), busy });
    }
    if (request.method !== "POST" || path !== "/render") {
      return json(response, 404, { error: "Not found" });
    }

    const streaming = (request.headers.accept ?? "").includes("application/x-ndjson");
    // A caller that goes away stops its render.
    const abort = new AbortController();
    response.on("close", () => {
      if (!response.writableFinished) abort.abort();
    });

    void (async () => {
      let timer: NodeJS.Timeout | undefined;
      busy++;
      try {
        const call = parseCall(await readJson(request), allowLocal);
        let progress = 0;
        if (streaming) {
          response.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
          response.write(JSON.stringify({ progress }) + "\n");
          timer = setInterval(() => response.write(JSON.stringify({ progress }) + "\n"), progressEvery);
        }
        const result = await work(call, (s) => (progress = s), abort.signal);
        clearInterval(timer);
        if (streaming) response.end(JSON.stringify({ result }) + "\n");
        else json(response, 200, result);
      } catch (error) {
        clearInterval(timer);
        if (abort.signal.aborted) return void response.destroy();
        const { status, body } = failure(error);
        if (response.headersSent) response.end(JSON.stringify(body) + "\n");
        else json(response, status, body);
      } finally {
        busy--;
      }
    })();
  });
};
