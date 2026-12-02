/**
 * What the API sends the renderer and what the renderer answers. Both sides
 * use this file, so they cannot drift apart.
 *
 *   POST /render
 *   Authorization: Bearer <token>
 *   Accept: application/x-ndjson
 *   { "version": 1, "clipId": "...", "request": { ... }, "upload": { "url": "...", "headers": { ... } } }
 *
 * `request` is a `RenderRequest` without `outputPath` (the renderer chooses
 * its own temporary file): in and out points, the layout, and a short-lived
 * read link for each original. `upload` is a short-lived link the finished
 * MP4 is sent to with one HTTP PUT. A job never carries an ffmpeg argument:
 * the renderer builds the command itself, with the same code the API uses.
 *
 * The answer is a stream of lines, each one JSON object:
 *
 *   {"progress": 12.5}                          seconds encoded so far, every few seconds
 *   {"result": { duration, width, height, sizeBytes, renderSeconds, uploadSeconds }}
 *   {"error": "...", "kind": "render" | "upload" | "internal", "detail": "..."}
 *
 * The last line is a result or an error. A stream that ends without one was
 * cut off. A job the renderer does not take at all is answered with a plain
 * HTTP status instead (400, 401, 503) and `{"error": "..."}`.
 */
import type { RenderRequest, RenderResult } from "./request.ts";

export const JOB_VERSION = 1;

export interface RenderJob {
  readonly version: typeof JOB_VERSION;
  /** Names the clip in the renderer's log. Nothing else uses it. */
  readonly clipId?: string;
  readonly request: Omit<RenderRequest, "outputPath">;
  /** Where the MP4 goes: one HTTP PUT with these headers, normally a presigned link. */
  readonly upload: { readonly url: string; readonly headers: Readonly<Record<string, string>> };
}

/** What the renderer reports for a finished clip. */
export interface RenderAnswer extends RenderResult {
  readonly renderSeconds: number;
  readonly uploadSeconds: number;
}

/**
 * Why a job that was taken did not produce a clip.
 *   render    ffmpeg refused the job or failed on it: the clip's own fault.
 *   upload    the clip was made but could not be sent to the upload link.
 *   internal  anything else that went wrong in the renderer.
 */
export type RenderFailureKind = "render" | "upload" | "internal";

export type RendererLine =
  | { readonly progress: number }
  | { readonly result: RenderAnswer }
  | { readonly error: string; readonly kind: RenderFailureKind; readonly detail?: string };

/** A job the renderer cannot take. The message says which field is wrong, never its value. */
export class BadJob extends Error {
  override readonly name = "BadJob";
}

export interface ParseJobOptions {
  /**
   * Also accept plain HTTP links and local paths. Off by default: every
   * input and the upload must be an HTTPS link. Local development and the
   * tests turn it on, because their bucket has no HTTPS.
   */
  readonly allowLocal?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Checks a request body and returns it as a job, or throws `BadJob`. */
export const parseJob = (body: unknown, options: ParseJobOptions = {}): RenderJob => {
  const allowLocal = options.allowLocal ?? false;
  if (!isRecord(body) || !isRecord(body.request) || !isRecord(body.upload)) {
    throw new BadJob("expected { version, request, upload }");
  }
  if (body.version !== JOB_VERSION) throw new BadJob(`version must be ${JOB_VERSION}`);

  const number = (value: unknown, name: string): number => {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new BadJob(`${name} must be a number`);
    return value;
  };
  const link = (value: unknown, name: string): string => {
    if (typeof value !== "string" || value === "") throw new BadJob(`${name} must be a link`);
    if (/^https:\/\//i.test(value)) return value;
    if (!allowLocal) throw new BadJob(`${name} must be an https link`);
    // A local path must be absolute: nothing that could be read as an ffmpeg option or protocol.
    if (/^http:\/\//i.test(value) || value.startsWith("/")) return value;
    throw new BadJob(`${name} must be a link or an absolute path`);
  };
  const input = (value: unknown, name: string) => {
    if (!isRecord(value)) throw new BadJob(`${name} must be an object`);
    return { source: link(value.source, `${name}.source`), offset: number(value.offset, `${name}.offset`) };
  };
  const list = (value: unknown, name: string): ReadonlyArray<unknown> => {
    if (!Array.isArray(value)) throw new BadJob(`${name} must be a list`);
    return value;
  };

  const r = body.request;
  const game =
    r.game === undefined
      ? undefined
      : {
          ...input(r.game, "request.game"),
          width: number((r.game as Record<string, unknown>).width, "request.game.width"),
          height: number((r.game as Record<string, unknown>).height, "request.game.height"),
        };
  const cams = list(r.cams, "request.cams").map((cam, i) => {
    const name = `request.cams[${i}]`;
    const base = input(cam, name);
    const c = cam as Record<string, unknown>;
    return { ...base, x: number(c.x, `${name}.x`), y: number(c.y, `${name}.y`), w: number(c.w, `${name}.w`) };
  });
  const audio = list(r.audio, "request.audio").map((track, i) => input(track, `request.audio[${i}]`));
  let canvas: RenderRequest["canvas"];
  if (r.canvas !== undefined) {
    if (!isRecord(r.canvas)) throw new BadJob("request.canvas must be an object");
    canvas = {
      width: number(r.canvas.width, "request.canvas.width"),
      height: number(r.canvas.height, "request.canvas.height"),
      fps: number(r.canvas.fps, "request.canvas.fps"),
    };
    // The frame rate is written into a filter, so it must be a plain positive number.
    if (!(canvas.fps > 0)) throw new BadJob("request.canvas.fps must be positive");
  }

  const url = body.upload.url;
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) throw new BadJob("upload.url must be a link");
  if (!allowLocal && !/^https:\/\//i.test(url)) throw new BadJob("upload.url must be an https link");
  const headers: Record<string, string> = {};
  if (body.upload.headers !== undefined) {
    if (!isRecord(body.upload.headers)) throw new BadJob("upload.headers must be an object");
    for (const [key, value] of Object.entries(body.upload.headers)) {
      if (!/^[A-Za-z0-9-]+$/.test(key) || typeof value !== "string" || /[\r\n]/.test(value)) {
        throw new BadJob("upload.headers must be plain header names and values");
      }
      headers[key.toLowerCase()] = value;
    }
  }
  if (body.clipId !== undefined && (typeof body.clipId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(body.clipId))) {
    throw new BadJob("clipId must be an id");
  }

  return {
    version: JOB_VERSION,
    ...(typeof body.clipId === "string" ? { clipId: body.clipId } : {}),
    request: {
      start: number(r.start, "request.start"),
      end: number(r.end, "request.end"),
      ...(game ? { game } : {}),
      cams,
      audio,
      ...(canvas ? { canvas } : {}),
    },
    upload: { url, headers },
  };
};

const KINDS: ReadonlyArray<RenderFailureKind> = ["render", "upload", "internal"];

/** One line of the renderer's answer, or undefined if it is not one. */
export const parseLine = (text: string): RendererLine | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (typeof value.progress === "number") return { progress: value.progress };
  if (typeof value.error === "string") {
    const kind = KINDS.find((k) => k === value.kind) ?? "internal";
    return { error: value.error, kind, ...(typeof value.detail === "string" ? { detail: value.detail } : {}) };
  }
  if (isRecord(value.result)) {
    const r = value.result;
    const fields = ["duration", "width", "height", "sizeBytes", "renderSeconds", "uploadSeconds"] as const;
    if (!fields.every((field) => typeof r[field] === "number" && Number.isFinite(r[field]))) return undefined;
    return {
      result: {
        duration: r.duration as number,
        width: r.width as number,
        height: r.height as number,
        sizeBytes: r.sizeBytes as number,
        renderSeconds: r.renderSeconds as number,
        uploadSeconds: r.uploadSeconds as number,
      },
    };
  }
  return undefined;
};
