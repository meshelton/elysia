// Run inside the vision image (packages/vision/Dockerfile) to prove it works:
// the addon loads, the image's own ffmpeg feeds it, a recording goes through
// the offline pass in a supervised worker with the right answers, and a
// native crash is survived. Exits 1 if anything is off.
//
// It imports only from ../src and Node itself, so it runs with no install.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addonPath, detectorIds, makeTestMedia, startVisionWorker } from "../src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "sc-vision-check-"));
const worker = startVisionWorker({ env: { SC_VISION_ALLOW_FAULTS: "1" } });
let failed = false;
const check = (name: string, got: unknown, expected: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(expected);
  failed ||= !ok;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `\n     got      ${JSON.stringify(got)}\n     expected ${JSON.stringify(expected)}`}`);
};
try {
  console.log(`node ${process.version} on ${process.platform}-${process.arch}`);
  console.log(spawnSync("ffmpeg", ["-version"]).stdout.toString().split("\n")[0]);
  console.log(`addon ${addonPath()}`);
  check("the addon loads and lists its detectors", await detectorIds(), ["test-pattern"]);

  const recording = join(dir, "feed.mp4");
  const began = performance.now();
  await makeTestMedia(recording, {
    duration: 20,
    video: { width: 1280, height: 720, rate: 30, markerEveryFrames: 150, flashes: [[7, 8]], background: "busy" },
    audio: { tones: [[3, 4]], noise: true },
  });
  const made = performance.now();
  const job = { source: recording, moduleId: "test-pattern", detectorOptions: { video: { fps: 15, width: 640, height: 360, format: "gray8" } } };
  const seen: string[] = [];
  for await (const o of worker.analyze(job)) if (o.kind !== "scene-change") seen.push(`${o.kind}@${Math.round(o.at * 10) / 10}`);
  const analysed = performance.now();
  check("a 20-second 720p recording gives the expected observations", seen.sort(), ["flash@7", "marker@0", "marker@10", "marker@15", "marker@5", "tone-end@4", "tone@3"]);
  console.log(`     made in ${((made - began) / 1000).toFixed(1)} s, analysed in ${((analysed - made) / 1000).toFixed(2)} s (${(20000 / (analysed - made)).toFixed(0)}x real time)`);

  let error = "none";
  try {
    for await (const _ of worker.analyze({ ...job, detectorOptions: { ...job.detectorOptions, fault: { kind: "segfault", atFrame: 30 } } }, { label: "feed A" }));
  } catch (e) {
    error = (e as Error).message;
  }
  check("a segfault in the detector fails that feed only", error, "feed A: the vision worker died (SIGSEGV)");
  let again = 0;
  for await (const _ of worker.analyze(job)) again += 1;
  check("the replaced worker analyses the next recording", [again > 0, worker.starts], [true, 2]);
} finally {
  await worker.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? "FAILED" : "The vision image works.");
process.exit(failed ? 1 : 0);
