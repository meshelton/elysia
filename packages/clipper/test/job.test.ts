/** The job format the API and the renderer speak, and the reading of ffmpeg's output. */
import { describe, expect, it } from "vitest";
import { BadJob, JOB_VERSION, parseJob, parseLine, type RenderJob } from "../src/job.ts";
import { lastLine, redactLinks, tailCollector } from "../src/output.ts";

const job: RenderJob = {
  version: JOB_VERSION,
  clipId: "0b9f2c1e-6a3d-4d55-9f0e-2a4b6c8d0e1f",
  request: {
    start: 100,
    end: 130,
    game: { source: "https://bucket/game.webm?X-Amz-Signature=abc", offset: 10, width: 1920, height: 1080 },
    cams: [{ source: "https://bucket/cam.mp4?X-Amz-Signature=def", offset: 12.5, x: 0.75, y: 0.7, w: 0.2 }],
    audio: [{ source: "https://bucket/mic.ogg?X-Amz-Signature=ghi", offset: 11 }],
  },
  upload: { url: "https://bucket/clips/x/clip.mp4?X-Amz-Signature=jkl", headers: { "content-type": "video/mp4" } },
};
const sent = (): Record<string, any> => JSON.parse(JSON.stringify(job));

describe("the render job", () => {
  it("survives being sent as JSON and read back, field for field", () => {
    expect(parseJob(sent())).toEqual(job);
  });

  it("carries a cameras-only clip's canvas and needs no clip id or upload headers", () => {
    const body = sent();
    delete body.clipId;
    delete body.request.game;
    delete body.upload.headers;
    body.request.canvas = { width: 1280, height: 720, fps: 60 };
    const parsed = parseJob(body);
    expect(parsed.request.game).toBeUndefined();
    expect(parsed.request.canvas).toEqual({ width: 1280, height: 720, fps: 60 });
    expect(parsed.clipId).toBeUndefined();
    expect(parsed.upload.headers).toEqual({});
  });

  it("drops anything it does not know, so a job can never carry an ffmpeg argument", () => {
    const body = sent();
    body.args = ["-i", "/etc/passwd"];
    body.request.outputPath = "/etc/cron.d/x";
    body.request.game.extra = "-f lavfi";
    const parsed = parseJob(body);
    expect(parsed).toEqual(job);
    expect(JSON.stringify(parsed)).not.toContain("outputPath");
  });

  it("refuses another version", () => {
    expect(() => parseJob({ ...sent(), version: 2 })).toThrow(/version must be 1/);
    const { version: _, ...unversioned } = sent();
    expect(() => parseJob(unversioned)).toThrow(BadJob);
  });

  it("takes only https links unless told otherwise", () => {
    const withSource = (source: unknown) => {
      const body = sent();
      body.request.game.source = source;
      return body;
    };
    for (const source of ["/etc/passwd", "http://b/g.mp4", "-i", "lavfi:testsrc2", "file:///etc/passwd", "", 7]) {
      expect(() => parseJob(withSource(source))).toThrow(BadJob);
    }
    const plainUpload = sent();
    plainUpload.upload.url = "http://b/out.mp4";
    expect(() => parseJob(plainUpload)).toThrow(/upload.url must be an https link/);

    // Local development: plain HTTP and absolute paths, and still nothing that could be an option.
    expect(parseJob(withSource("/tmp/g.mp4"), { allowLocal: true }).request.game?.source).toBe("/tmp/g.mp4");
    expect(parseJob(withSource("http://127.0.0.1:9009/b/g.mp4"), { allowLocal: true }).request.game?.source).toMatch(/^http:/);
    expect(parseJob(plainUpload, { allowLocal: true }).upload.url).toBe("http://b/out.mp4");
    for (const source of ["-i", "lavfi:testsrc2", "concat:a|b", "relative.mp4"]) {
      expect(() => parseJob(withSource(source), { allowLocal: true })).toThrow(BadJob);
    }
  });

  it("names the wrong field without repeating its value", () => {
    const body = sent();
    body.request.cams[0].w = "wide?X-Amz-Signature=secret";
    expect(() => parseJob(body)).toThrow("request.cams[0].w must be a number");
    for (const broken of [
      { ...sent(), upload: undefined },
      { ...sent(), request: { ...sent().request, cams: "none" } },
      { ...sent(), request: { ...sent().request, start: Number.NaN } },
      { ...sent(), request: { ...sent().request, canvas: { width: 2, height: 2, fps: 0 } } },
      { ...sent(), upload: { url: "https://b/x", headers: { "bad header": "x" } } },
      { ...sent(), upload: { url: "https://b/x", headers: { ok: "x\r\ninjected: y" } } },
      { ...sent(), clipId: "not an id!" },
      "nothing",
    ]) {
      expect(() => parseJob(broken)).toThrow(BadJob);
    }
  });
});

describe("the renderer's answer", () => {
  it("reads progress, result and error lines", () => {
    expect(parseLine('{"progress":12.5}')).toEqual({ progress: 12.5 });
    const result = { duration: 30, width: 1920, height: 1080, sizeBytes: 5, renderSeconds: 27.1, uploadSeconds: 1.2 };
    expect(parseLine(JSON.stringify({ result }))).toEqual({ result });
    expect(parseLine('{"error":"ffmpeg failed","kind":"render","detail":"tail"}')).toEqual({
      error: "ffmpeg failed",
      kind: "render",
      detail: "tail",
    });
  });

  it("treats an error of an unknown kind as the renderer's own, and rubbish as no line at all", () => {
    expect(parseLine('{"error":"x","kind":"surprise"}')).toEqual({ error: "x", kind: "internal" });
    expect(parseLine('{"error":"x"}')).toEqual({ error: "x", kind: "internal" });
    for (const text of ["", "<html>524</html>", "null", "[]", '{"result":{"duration":"30"}}', '{"result":{}}']) {
      expect(parseLine(text)).toBeUndefined();
    }
  });
});

describe("ffmpeg's log", () => {
  it("keeps the last lines of a log that arrives in pieces", () => {
    const log = tailCollector(2);
    log.add("one\ntw");
    log.add("o\nthree\nfo");
    expect(log.text()).toBe("three\nfo");
    log.add("ur\n");
    expect(log.text()).toBe("three\nfour");
    expect(lastLine(log.text())).toBe("four");
  });

  it("takes the signature out of every link", () => {
    const text = `https://b/sessions/1/original/2.mp4?X-Amz-Signature=abc&X-Amz-Credential=key : Server returned 404`;
    expect(redactLinks(text)).toBe("https://b/sessions/1/original/2.mp4?<redacted> : Server returned 404");
  });
});
