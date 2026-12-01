// Runs the renderer's HTTP server locally with real ffmpeg. The inputs come
// from a local HTTP server that honours Range requests, and the result goes to
// it with a PUT, the way a presigned Spaces link is used.
import { execFileSync, spawnSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildArgs, makeServer, parseCall, prepareWarmFile, probe } from "../src/index.ts";
import type { RenderAnswer, RenderRequest, RenderResult } from "../src/index.ts";
import type * as Server from "../../server/src/services/Clipper.ts";

// The renderer's request and result are the server's, field for field.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sameRequest: Same<RenderRequest, Server.RenderRequest> = true;
const sameResult: Same<RenderResult, Server.RenderResult> = true;

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

const listen = (server: http.Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
  );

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

  it("matches the server's contract", () => {
    expect(sameRequest && sameResult).toBe(true);
  });

  it("seeks each input by its own offset and opens a shared source once", () => {
    const args = buildArgs(request);
    const inputs = args.flatMap((arg, i) => (arg === "-i" ? [`${args[i - 3]} ${args[i + 1]}`] : []));
    expect(inputs).toEqual(["90 https://bucket/game.webm", "87.5 https://bucket/cam.mp4", "89 https://bucket/mic.ogg"]);
    expect(args.filter((arg) => arg === "-t").length).toBe(4);
    expect(args.at(-1)).toBe("/tmp/out.mp4");
  });

  it("places the camera in fractions of the frame and mixes the audio", () => {
    const graph = buildArgs(request)[buildArgs(request).indexOf("-filter_complex") + 1]!;
    expect(graph).toContain("[1:v]scale=384:-2[c0]");
    expect(graph).toContain("[v0][c0]overlay=1440:756");
    expect(graph).toContain("[0:a][2:a]amix=inputs=2");
  });

  it("refuses a clip that ends before it starts", () => {
    expect(() => buildArgs({ ...request, end: 100 })).toThrow(/end must be after/);
  });
});

describe("request checks", () => {
  const body = {
    request: { start: 0, end: 1, game: { source: "https://b/g.mp4", offset: 0, width: 1280, height: 720 }, cams: [], audio: [] },
    upload: { url: "https://b/out.mp4" },
  };

  it("accepts https links", () => {
    expect(parseCall(body, false).request.game?.source).toBe("https://b/g.mp4");
  });

  it("refuses local paths, test sources and plain http unless allowed", () => {
    const withSource = (source: string) => ({ ...body, request: { ...body.request, game: { ...body.request.game, source } } });
    for (const source of ["/etc/passwd", "lavfi:testsrc2", "http://b/g.mp4", "-i"]) {
      expect(() => parseCall(withSource(source), false)).toThrow(/must be an? (https )?link/);
    }
    expect(() => parseCall({ ...body, upload: { url: "http://b/out.mp4" } }, false)).toThrow(/https/);
    expect(parseCall(withSource("/tmp/g.mp4"), true).request.game?.source).toBe("/tmp/g.mp4");
  });

  it("refuses a clip with no picture and a missing upload", () => {
    expect(() => parseCall({ ...body, request: { ...body.request, game: undefined } }, true)).toThrow(/needs a game/);
    expect(() => parseCall({ request: body.request }, true)).toThrow(/Expected/);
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

describe.skipIf(!hasFfmpeg)("the server, with real ffmpeg", () => {
  let dir: string;
  let renderer: http.Server;
  let rendererUrl: string;
  let bucket: http.Server;
  let bucketUrl: string;
  /** Range headers the bucket was asked for, and what was PUT to it. */
  const ranges: string[] = [];
  const puts: Array<{ path: string; length: string | undefined; chunked: boolean }> = [];
  let refuseUploads = false;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "renderer-test-"));
    // A 4-second 640x360 "game" with a tone, and a 4-second 320x240 "camera".
    execFileSync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=60:d=4", "-f", "lavfi", "-i", "sine=f=440:d=4",
      "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", join(dir, "game.mp4"),
    ]);
    execFileSync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "smptebars=s=320x240:r=30:d=4",
      "-c:v", "libx264", "-preset", "ultrafast", join(dir, "cam.mp4"),
    ]);

    bucket = http.createServer(async (request, response) => {
      const path = join(dir, new URL(request.url!, "http://bucket").pathname);
      if (request.method === "PUT") {
        puts.push({
          path,
          length: request.headers["content-length"],
          chunked: request.headers["transfer-encoding"] === "chunked",
        });
        if (refuseUploads) {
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
    bucketUrl = await listen(bucket);
    renderer = makeServer({ allowLocalSources: true, workDir: dir, progressEverySeconds: 0.05 });
    rendererUrl = await listen(renderer);
  }, 60_000);

  afterAll(async () => {
    renderer?.closeAllConnections();
    bucket?.closeAllConnections();
    renderer?.close();
    bucket?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const call = (output: string, overrides: Record<string, unknown> = {}) => ({
    request: {
      start: 11,
      end: 13,
      // On the session's timeline the game starts at 10 s and the camera at 10.5 s.
      game: { source: `${bucketUrl}/game.mp4`, offset: 10, width: 640, height: 360 },
      cams: [{ source: `${bucketUrl}/cam.mp4`, offset: 10.5, x: 0.7, y: 0.65, w: 0.25 }],
      audio: [{ source: `${bucketUrl}/game.mp4`, offset: 10 }],
      ...overrides,
    },
    upload: { url: `${bucketUrl}/${output}`, headers: { "x-amz-acl": "private" } },
  });

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${rendererUrl}/render`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  it("answers the health check", async () => {
    const health = (await (await fetch(`${rendererUrl}/health`)).json()) as { ok: boolean; cpus: number; busy: number };
    expect(health.ok).toBe(true);
    expect(health.cpus).toBeGreaterThan(0);
    expect(health.busy).toBe(0);
  });

  it("renders from HTTP inputs, uploads with a PUT and reports the clip", async () => {
    const response = await post(call("out.mp4"));
    expect(response.status).toBe(200);
    const answer = (await response.json()) as RenderAnswer;
    expect(answer.width).toBe(640);
    expect(answer.height).toBe(360);
    expect(answer.duration).toBeGreaterThan(1.9);
    expect(answer.duration).toBeLessThan(2.1);
    expect(answer.renderSeconds).toBeGreaterThan(0);

    // ffmpeg read the inputs with Range requests.
    expect(ranges.length).toBeGreaterThan(0);
    // The upload was one PUT with a Content-Length, not a chunked body.
    expect(puts.at(-1)).toMatchObject({ path: join(dir, "out.mp4"), length: String(answer.sizeBytes), chunked: false });

    // What arrived is the clip: H.264 at 60 frames a second, and AAC.
    const uploaded = await probe(join(dir, "out.mp4"));
    expect(uploaded).toEqual({ duration: answer.duration, width: 640, height: 360, sizeBytes: answer.sizeBytes });
    const streams = JSON.parse(
      execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,r_frame_rate", "-of", "json", join(dir, "out.mp4")], { encoding: "utf8" }),
    ).streams as Array<{ codec_name: string; r_frame_rate: string }>;
    expect(streams.map((s) => s.codec_name).sort()).toEqual(["aac", "h264"]);
    expect(streams.find((s) => s.codec_name === "h264")!.r_frame_rate).toBe("60/1");

    // Nothing is left in the work directory.
    expect((await readdir(dir)).filter((name) => name.startsWith("render-"))).toEqual([]);
  }, 60_000);

  it("streams progress lines when asked, ending with the result", async () => {
    const response = await post(call("streamed.mp4", { game: { source: "lavfi:testsrc2=s=640x360:r=60,realtime", offset: 0, width: 640, height: 360 }, start: 0, end: 1, cams: [], audio: [] }), {
      accept: "application/x-ndjson",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson");
    const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.length).toBeGreaterThan(2);
    expect(lines[0]).toEqual({ progress: 0 });
    expect(lines.at(-1).result).toMatchObject({ width: 640, height: 360 });
    expect((await stat(join(dir, "streamed.mp4"))).size).toBe(lines.at(-1).result.sizeBytes);
  }, 60_000);

  it("answers 400 to a bad request and 404 elsewhere", async () => {
    expect((await post({ request: {} })).status).toBe(400);
    expect((await fetch(`${rendererUrl}/render`, { method: "POST", body: "not json" })).status).toBe(400);
    expect((await fetch(`${rendererUrl}/nothing`)).status).toBe(404);
  });

  it("answers 422 with ffmpeg's words when an input cannot be read", async () => {
    const response = await post(call("never.mp4", { game: { source: `${bucketUrl}/missing.mp4`, offset: 10, width: 640, height: 360 }, audio: [] }));
    expect(response.status).toBe(422);
    const body = (await response.json()) as { error: string; detail: string };
    expect(body.error).toMatch(/ffmpeg exited/);
    expect(body.detail).toMatch(/404/);
  }, 60_000);

  it("answers 502 when the upload is refused", async () => {
    refuseUploads = true;
    try {
      const response = await post(call("refused.mp4"));
      expect(response.status).toBe(502);
      expect(((await response.json()) as { error: string }).error).toMatch(/403: SignatureDoesNotMatch/);
    } finally {
      refuseUploads = false;
    }
  }, 60_000);

  it("only takes https links unless told otherwise", async () => {
    const strict = makeServer();
    const url = await listen(strict);
    try {
      const response = await fetch(`${url}/render`, { method: "POST", body: JSON.stringify(call("x.mp4")) });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toMatch(/https/);
    } finally {
      strict.close();
    }
  });
});
