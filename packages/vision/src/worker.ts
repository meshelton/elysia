/**
 * The vision worker: the child process that loads the native addon.
 *
 * Started by `supervisor.ts` with `child_process.fork`, never imported. It
 * runs ffmpeg and the detector itself, so no frame or sample ever crosses a process
 * boundary: only jobs come in and observations go out, as small messages.
 * If native code kills this process, the supervisor reports it and starts
 * another one.
 */
import { loadAddon } from "./native.ts";
import { analyzeRecording } from "./offline.ts";
import type { AnalyzeProgress } from "./offline.ts";
import type { FromWorker, ToWorker } from "./protocol.ts";

if (!process.send) {
  console.error("worker.ts is started by the vision supervisor (packages/vision/src/supervisor.ts), not run by hand.");
  process.exit(2);
}

/** Sends a message and waits until it has been written, so a slow parent slows this side down. */
const send = (message: FromWorker) =>
  new Promise<void>((resolve) => {
    process.send!(message, undefined, undefined, () => resolve());
  });

const HEARTBEAT_MS = 200;
const running = new Map<string, AbortController>();

const analyze = async (id: string, job: Extract<ToWorker, { type: "analyze" }>["job"]) => {
  const abort = new AbortController();
  running.set(id, abort);
  let lastBeat = 0;
  let latest: AnalyzeProgress | undefined;
  try {
    const observations = analyzeRecording({
      ...job,
      signal: abort.signal,
      // The heartbeat is tied to the detector answering, so a detector that
      // hangs goes quiet and the supervisor notices.
      onProgress: (progress) => {
        latest = progress;
        const now = Date.now();
        if (now - lastBeat >= HEARTBEAT_MS) {
          lastBeat = now;
          void send({ type: "progress", id, progress });
        }
      },
    });
    for await (const observation of observations) await send({ type: "observation", id, observation });
    // The last word on how far it got, whenever the last heartbeat was.
    if (latest) await send({ type: "progress", id, progress: latest });
    await send({ type: "done", id });
  } catch (error) {
    const e = error instanceof Error ? error : new Error(String(error));
    await send({
      type: "error",
      id,
      name: e.name,
      message: e.message,
      code: typeof (e as { code?: unknown }).code === "string" ? ((e as unknown as { code: string }).code) : undefined,
      cancelled: abort.signal.aborted,
    });
  } finally {
    running.delete(id);
  }
};

process.on("message", (message: ToWorker) => {
  switch (message.type) {
    case "analyze":
      void analyze(message.id, message.job);
      break;
    case "cancel":
      running.get(message.id)?.abort(new Error("cancelled"));
      break;
    case "fault":
      // For the crash-isolation tests: fail outside any job.
      loadAddon()
        .fault(message.kind)
        .catch((error: unknown) => console.error(`fault ${message.kind}: ${error instanceof Error ? error.message : String(error)}`));
      break;
  }
});

// The parent closing the channel (or dying) ends this process and, with it, its ffmpeg children.
process.on("disconnect", () => process.exit(0));

void send({ type: "ready", pid: process.pid });
