// The renderer's HTTP server. First with a stand-in for ffmpeg, to check what
// it answers and when; then with real ffmpeg, where the inputs come from a
// local HTTP server that honours Range requests and the result goes to it
// with a PUT, the way a presigned Spaces link is used.
import { buildFfmpegArgs, JOB_VERSION, type RenderAnswer, type RenderRequest } from "@smash-clips/clipper";
import { frame, makeTone, makeVideo, probe, samples, toneLevel } from "@smash-clips/clipper/testing";
import { spawnSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authorized, failure, makeServer, prepareWarmFile, renderArgs, RenderFailed } from "../src/index.ts";
import type { ServerOptions } from "../src/index.ts";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

const listen = (server: http.Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
  );

/** A bucket that takes PUTs and serves GETs with Range, over plain HTTP. */
const makeBucket = (dir: string) => {
  const ranges: string[] = [];
  const puts: Array<{ path: string; length: string | undefined; chunked: boolean; contentType: string | undefined }> = [];
  const state = { refuseUploads: false };
  const server = http.createServer(async (request, response) => {
    const path = join(dir, new URL(request.url!, "http://bucket").pathname);
    if (request.method === "PUT") {
      puts.push({
        path,
        length: request.headers["content-length"],
        chunked: request.headers["transfer-encoding"] === "chunked",
        contentType: request.headers["content-type"],
      });
      if (state.refuseUploads) {
        // Answers before the body has arrived and hangs up, as a refused link does.
        response.writeHead(403, { connection: "close" }).end("SignatureDoesNotMatch");
        return void request.resume();
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      await writeFile(path, Buffer.concat(chunks));
      return void response.writeHead(200).end();
    }
    const size = await stat(path).then((s) => s.size, () => undefined);
    if (size === undefined) return void response.writeHead(404).end();
    const range = request.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    if (!range) {
      response.writeHead(200, { "content-length": size, "accept-ranges": "bytes" });
      return void createReadStream(path).pipe(response);
    }
    ranges.push(request.headers.range!);
    const from = Number(range[1]);
    const to = range[2] ? Number(range[2]) : size - 1;
    response.writeHead(206, {
      "content-length": to - from + 1,
      "content-range": `bytes ${from}-${to}/${size}`,
      "accept-ranges": "bytes",
    });
    createReadStream(path, { start: from, end: to }).pipe(response);
  });
  return { server, ranges, puts, state };
};

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${url}/render`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const ndjson = { accept: "application/x-ndjson" };
const linesOf = async (response: Response) =>
  (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, any>);

describe("ffmpeg arguments", () => {
  const request: RenderRequest = {
    start: 100,
    end: 130,
    game: { source: "https://bucket/game.webm", offset: 10, width: 1920, height: 1080 },
    cams: [{ source: "https://bucket/cam.mp4", offset: 12.5, x: 0.75, y: 0.7, w: 0.2 }],
    audio: [
      { source: "https://bucket/game.webm", offset: 10 },
      { source: "https://bucket/mic.ogg", offset: 11 },
    ],
    outputPath: "/tmp/out.mp4",
  };

  it("are the site's own, plus progress reporting", () => {
    expect(renderArgs(request)).toEqual(["-progress", "pipe:1", ...buildFfmpegArgs(request)]);
    // Spot checks that this is the real clipper: read timeouts, exact seeks, the site's encoder settings.
    const args = renderArgs(request);
    expect(args.filter((arg) => arg === "-rw_timeout")).toHaveLength(3);
    expect(args.join(" ")).toContain("-ss 90.000 -i https://bucket/game.webm");
    expect(args.join(" ")).toContain("-preset veryfast -crf 20");
    expect(args.join(" ")).toContain("-b:a 192k");
  });

  it("turn a request no command can satisfy into a render failure", () => {
    expect(() => renderArgs({ ...request, end: 100 })).toThrow(RenderFailed);
    expect(() => renderArgs({ ...request, game: undefined, cams: [], audio: [] })).toThrow(/Nothing selected/);
  });
});

describe("failures and tokens", () => {
  it("says what kind of failure it was, and never repeats a link's signature", () => {
    const signed = "https://b/original/1.mp4?X-Amz-Signature=abc";
    expect(failure(new RenderFailed(`ffmpeg failed: ${signed} : Server returned 403`, `[https] ${signed}`))).toEqual({
      status: 422,
      body: {
        error: "ffmpeg failed: https://b/original/1.mp4?<redacted> : Server returned 403",
        kind: "render",
        detail: "[https] https://b/original/1.mp4?<redacted>",
      },
    });
    expect(failure(new Error(`connect ECONNREFUSED ${signed}`))).toEqual({
      status: 500,
      body: { error: "connect ECONNREFUSED https://b/original/1.mp4?<redacted>", kind: "internal" },
    });
  });

  it("compares bearer tokens exactly", () => {
    expect(authorized("Bearer s3cret", "s3cret")).toBe(true);
    for (const header of [undefined, "", "Bearer", "Bearer s3cre", "Bearer s3cret ", "bearer s3cret", "s3cret"]) {
      expect(authorized(header, "s3cret")).toBe(false);
    }
  });
});

describe("the page-cache filler", () => {
  it("writes a file of the wanted size once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "renderer-warm-"));
    try {
      const path = join(dir, "warm");
      await prepareWarmFile({ path, megabytes: 3 });
      expect((await stat(path)).size).toBe(3 * 1024 * 1024);
      const written = (await stat(path)).mtimeMs;
      // The right size already: read again, not rewritten.
      await prepareWarmFile({ path, megabytes: 3 });
      expect((await stat(path)).mtimeMs).toBe(written);
      // A new size rewrites it.
      await prepareWarmFile({ path, megabytes: 1 });
      expect((await stat(path)).size).toBe(1024 * 1024);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the server, with a stand-in for ffmpeg", () => {
  let dir: string;
  let bucket: ReturnType<typeof makeBucket>;
  let bucketUrl: string;
  const servers: http.Server[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "renderer-fake-"));
    bucket = makeBucket(dir);
    bucketUrl = await listen(bucket.server);
  });
  afterAll(async () => {
    for (const server of [...servers, bucket.server]) {
      server.closeAllConnections();
      server.close();
    }
    await rm(dir, { recursive: true, force: true });
  });

  /** A server whose "ffmpeg" writes a few bytes, after whatever `during` does. */
  const start = async (options: ServerOptions & { readonly during?: (signal: AbortSignal) => Promise<void> } = {}) => {
    const log: string[] = [];
    const requests: RenderRequest[] = [];
    const server = makeServer({
      allowLocalSources: true,
      workDir: dir,
      progressEverySeconds: 0.02,
      log: (line) => log.push(line),
      render: async (request, { onProgress, signal }) => {
        requests.push(request);
        onProgress?.(0.5);
        await options.during?.(signal!);
        await writeFile(request.outputPath, "clip");
        return { duration: 1, width: 320, height: 180, sizeBytes: 4 };
      },
      ...options,
    });
    servers.push(server);
    return { url: await listen(server), log, requests };
  };

  const job = (output: string) => ({
    version: JOB_VERSION,
    clipId: "clip-1",
    request: {
      start: 1,
      end: 2,
      game: { source: `${bucketUrl}/game.mp4?X-Amz-Signature=readsecret`, offset: 0, width: 320, height: 180 },
      cams: [],
      audio: [],
    },
    upload: { url: `${bucketUrl}/${output}?X-Amz-Signature=writesecret`, headers: { "content-type": "video/mp4" } },
  });

  it("hands ffmpeg the job's request with a temporary output path, uploads, and cleans up", async () => {
    const { url, requests, log } = await start();
    const response = await post(url, job("out.mp4"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ duration: 1, width: 320, height: 180, sizeBytes: 4 });
    expect(requests[0]).toMatchObject({ start: 1, end: 2, game: { width: 320 }, cams: [], audio: [] });
    expect(requests[0]!.outputPath.startsWith(dir)).toBe(true);
    expect(bucket.puts.at(-1)).toMatchObject({ path: join(dir, "out.mp4"), length: "4", chunked: false, contentType: "video/mp4" });
    expect((await readdir(dir)).filter((name) => name.startsWith("render-"))).toEqual([]);
    // One line when it starts and one when it ends, naming the clip and no link.
    expect(log).toHaveLength(2);
    expect(log[0]).toBe("render of clip clip-1 started");
    expect(log[1]).toMatch(/^render of clip clip-1 done: 1\.00 s of 320x180, 4 bytes/);
  });

  it("streams progress lines while it works, ending with the result", async () => {
    const { url } = await start({ during: () => new Promise((resolve) => setTimeout(resolve, 150)) });
    const response = await post(url, job("streamed.mp4"), ndjson);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson");
    const lines = await linesOf(response);
    expect(lines.length).toBeGreaterThan(3);
    expect(lines[0]).toEqual({ progress: 0 });
    expect(lines.at(-2)).toEqual({ progress: 0.5 });
    expect(lines.at(-1)!.result).toMatchObject({ width: 320, height: 180, sizeBytes: 4 });
  });

  it("reports a failed render in the stream as the clip's fault, without the links' signatures", async () => {
    const { url, log } = await start({
      render: async (request) => {
        throw new RenderFailed(`ffmpeg failed: ${request.game!.source} : Server returned 403 Forbidden`, `tail ${request.game!.source}`);
      },
    });
    const lines = await linesOf(await post(url, job("never.mp4"), ndjson));
    expect(lines.at(-1)).toEqual({
      error: `ffmpeg failed: ${bucketUrl}/game.mp4?<redacted> : Server returned 403 Forbidden`,
      kind: "render",
      detail: `tail ${bucketUrl}/game.mp4?<redacted>`,
    });
    expect(log.join("\n")).not.toContain("readsecret");
    // Without streaming the same failure is a 422.
    expect((await post(url, job("never.mp4"))).status).toBe(422);
  });

  it("reports a refused upload as an upload failure", async () => {
    const { url, log } = await start();
    bucket.state.refuseUploads = true;
    try {
      const lines = await linesOf(await post(url, job("refused.mp4"), ndjson));
      expect(lines.at(-1)).toMatchObject({ kind: "upload", error: expect.stringMatching(/refused with 403: SignatureDoesNotMatch/) });
      expect((await post(url, job("refused.mp4"))).status).toBe(502);
      expect(log.join("\n")).not.toContain("writesecret");
    } finally {
      bucket.state.refuseUploads = false;
    }
  });

  it("reports anything else that breaks as its own failure", async () => {
    const { url } = await start({
      render: async () => {
        throw new Error("spawn ffmpeg ENOENT");
      },
    });
    const lines = await linesOf(await post(url, job("broken.mp4"), ndjson));
    expect(lines.at(-1)).toEqual({ error: "spawn ffmpeg ENOENT", kind: "internal" });
    expect((await post(url, job("broken.mp4"))).status).toBe(500);
  });

  it("answers 400 to a job it cannot read, before any stream starts, and 404 elsewhere", async () => {
    const { url, requests } = await start();
    for (const body of [{ request: {} }, "not json", { ...job("x.mp4"), version: 99 }]) {
      const response = await post(url, body, ndjson);
      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toBe("application/json");
    }
    expect((await fetch(`${url}/nothing`)).status).toBe(404);
    expect(requests).toEqual([]);
  });

  it("only takes https links unless told otherwise", async () => {
    const { url, requests } = await start({ allowLocalSources: false });
    const response = await post(url, job("x.mp4"));
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toMatch(/must be an https link/);
    expect(requests).toEqual([]);
  });

  it("asks for its token on every request when it has one", async () => {
    const { url, requests } = await start({ token: "s3cret" });
    expect((await fetch(`${url}/health`)).status).toBe(401);
    expect((await post(url, job("t.mp4"))).status).toBe(401);
    expect((await post(url, job("t.mp4"), { authorization: "Bearer wrong!" })).status).toBe(401);
    expect(requests).toEqual([]);
    expect((await fetch(`${url}/health`, { headers: { authorization: "Bearer s3cret" } })).status).toBe(200);
    expect((await post(url, job("t.mp4"), { authorization: "Bearer s3cret" })).status).toBe(200);
  });

  it("turns a second render away while one is running", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { url } = await start({ during: () => held });
    const first = post(url, job("first.mp4"), ndjson);
    // Wait until the first one is counted.
    for (;;) {
      const health = (await (await fetch(`${url}/health`)).json()) as { busy: number };
      if (health.busy === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const second = await post(url, job("second.mp4"), ndjson);
    expect(second.status).toBe(503);
    release();
    expect((await linesOf(await first)).at(-1)!.result).toBeDefined();
    expect(((await (await fetch(`${url}/health`)).json()) as { busy: number }).busy).toBe(0);
  });

  it("stops the render when the caller goes away", async () => {
    let stopped!: () => void;
    const wasStopped = new Promise<void>((resolve) => (stopped = resolve));
    const { url, log } = await start({
      during: (signal) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => {
            stopped();
            reject(new Error("killed"));
          }),
        ),
    });
    // The answer has started (the headers are here); then the caller hangs up.
    const response = await post(url, job("gone.mp4"), ndjson);
    await response.body!.cancel();
    await wasStopped;
    await expect.poll(() => log.at(-1)).toBe("render of clip clip-1 stopped: the caller went away");
    expect(bucket.puts.some((put) => put.path.endsWith("gone.mp4"))).toBe(false);
  });
});

describe.skipIf(!hasFfmpeg)("the server, with real ffmpeg", () => {
  let dir: string;
  let renderer: http.Server;
  let rendererUrl: string;
  let bucket: ReturnType<typeof makeBucket>;
  let bucketUrl: string;
  const log: string[] = [];
  const red = [255, 0, 0] as const;
  const blue = [0, 0, 255] as const;
  const white = [255, 255, 255] as const;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "renderer-test-"));
    // A 4-second 320x180 "game" that is red with a 440 Hz tone, a second blue
    // one, a white 160x120 "camera", and a microphone with an 880 Hz tone.
    await Promise.all([
      makeVideo(join(dir, "game.mp4"), { width: 320, height: 180, colours: [red, red, red, red], toneHz: 440, fps: 60 }),
      makeVideo(join(dir, "game2.mp4"), { width: 320, height: 180, colours: [blue, blue, blue, blue] }),
      makeVideo(join(dir, "cam.mp4"), { width: 160, height: 120, colours: [white, white, white, white] }),
      makeTone(join(dir, "mic.m4a"), { hz: 880, seconds: 4 }),
    ]);
    bucket = makeBucket(dir);
    bucketUrl = await listen(bucket.server);
    renderer = makeServer({ allowLocalSources: true, workDir: dir, progressEverySeconds: 0.05, log: (line) => log.push(line) });
    rendererUrl = await listen(renderer);
  }, 60_000);

  afterAll(async () => {
    renderer?.closeAllConnections();
    bucket?.server.closeAllConnections();
    renderer?.close();
    bucket?.server.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const job = (output: string, request: Record<string, unknown> = {}) => ({
    version: JOB_VERSION,
    request: {
      start: 11,
      end: 13,
      // On the session's timeline the game starts at 10 s and the camera at 10.5 s.
      game: { source: `${bucketUrl}/game.mp4`, offset: 10, width: 320, height: 180 },
      cams: [{ source: `${bucketUrl}/cam.mp4`, offset: 10.5, x: 0.75, y: 0, w: 0.25 }],
      audio: [
        { source: `${bucketUrl}/game.mp4`, offset: 10 },
        { source: `${bucketUrl}/mic.m4a`, offset: 10 },
      ],
      ...request,
    },
    upload: { url: `${bucketUrl}/${output}`, headers: { "content-type": "video/mp4" } },
  });

  it("answers the health check", async () => {
    const health = (await (await fetch(`${rendererUrl}/health`)).json()) as { ok: boolean; cpus: number; busy: number };
    expect(health).toMatchObject({ ok: true, busy: 0 });
    expect(health.cpus).toBeGreaterThan(0);
  });

  it("renders picture in picture from HTTP inputs, mixes both sounds, uploads with a PUT and reports the clip", async () => {
    const response = await post(rendererUrl, job("out.mp4"));
    expect(response.status).toBe(200);
    const answer = (await response.json()) as RenderAnswer;
    expect(answer).toMatchObject({ width: 320, height: 180 });
    expect(Math.abs(answer.duration - 2)).toBeLessThan(0.05);
    expect(answer.renderSeconds).toBeGreaterThan(0);

    // ffmpeg read the inputs with Range requests.
    expect(bucket.ranges.length).toBeGreaterThan(0);
    // The upload was one PUT with a Content-Length, not a chunked body.
    expect(bucket.puts.at(-1)).toMatchObject({ path: join(dir, "out.mp4"), length: String(answer.sizeBytes), chunked: false });

    // What arrived is the clip the site makes: H.264 at the game's 60 frames a second, and stereo AAC.
    const out = join(dir, "out.mp4");
    const probed = await probe(out);
    expect(probed.duration).toBe(answer.duration);
    expect((await stat(out)).size).toBe(answer.sizeBytes);
    expect(probed.streams.map((s) => s.codec_name).sort()).toEqual(["aac", "h264"]);
    expect(probed.streams.find((s) => s.codec_name === "h264")!.r_frame_rate).toBe("60/1");

    // The game fills the frame and the camera sits in its top right corner.
    const picture = await frame(out, 30, { width: 320, height: 180 });
    expect(picture.at(80, 120)[0]).toBeGreaterThan(180);
    expect(picture.at(80, 120)[2]).toBeLessThan(80);
    expect(Math.min(...picture.at(300, 20))).toBeGreaterThan(180);
    // Both tones are in the mix.
    const pcm = await samples(out);
    expect(toneLevel(pcm, 440)).toBeGreaterThan(0.05);
    expect(toneLevel(pcm, 880)).toBeGreaterThan(0.05);

    // Nothing is left in the work directory, and the log names no link.
    expect((await readdir(dir)).filter((name) => name.startsWith("render-"))).toEqual([]);
    expect(log.at(-1)).toMatch(/^render of a clip done: 2\.0\d s of 320x180/);
  }, 60_000);

  it("renders two feeds side by side on a canvas, with no game picture", async () => {
    const response = await post(
      rendererUrl,
      job("boxes.mp4", {
        start: 10,
        end: 11,
        game: undefined,
        canvas: { width: 320, height: 180, fps: 30 },
        cams: [
          { source: `${bucketUrl}/game.mp4`, offset: 10, x: 0, y: 0.25, w: 0.5 },
          { source: `${bucketUrl}/game2.mp4`, offset: 10, x: 0.5, y: 0.25, w: 0.5 },
        ],
        audio: [],
      }),
      ndjson,
    );
    const lines = await linesOf(response);
    expect(lines[0]).toEqual({ progress: 0 });
    const result = lines.at(-1)!.result as RenderAnswer;
    expect(result).toMatchObject({ width: 320, height: 180 });
    expect((await stat(join(dir, "boxes.mp4"))).size).toBe(result.sizeBytes);
    const picture = await frame(join(dir, "boxes.mp4"), 10, { width: 320, height: 180 });
    // Red on the left, blue on the right, and the black canvas above them.
    expect(picture.at(80, 90)[0]).toBeGreaterThan(180);
    expect(picture.at(240, 90)[2]).toBeGreaterThan(180);
    expect(Math.max(...picture.at(160, 10))).toBeLessThan(40);
    // No sound was asked for, so there is none.
    expect((await probe(join(dir, "boxes.mp4"))).streams.map((s) => s.codec_type)).toEqual(["video"]);
  }, 60_000);

  it("fails the clip with ffmpeg's words, signature removed, when an input cannot be read", async () => {
    const response = await post(
      rendererUrl,
      job("never.mp4", { game: { source: `${bucketUrl}/missing.mp4?X-Amz-Signature=secret`, offset: 10, width: 320, height: 180 }, audio: [] }),
    );
    expect(response.status).toBe(422);
    const body = (await response.json()) as { error: string; kind: string; detail: string };
    expect(body.kind).toBe("render");
    expect(body.error).toMatch(/^ffmpeg failed: /);
    expect(body.detail).toMatch(/404/);
    expect(JSON.stringify(body) + log.join("\n")).not.toContain("secret");
  }, 60_000);
});
