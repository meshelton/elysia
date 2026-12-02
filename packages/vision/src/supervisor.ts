/**
 * Crash isolation for vision: the detector runs in a child process, and this
 * side watches it.
 *
 * DESIGN.md kept vision on its own runner pool so that a crash in native code
 * could not take down the API. Until the cluster pools exist (D23) this gives
 * the same protection inside one deployment (D35): the process that calls
 * `startVisionWorker` never loads the addon.
 *
 *   const worker = startVisionWorker();
 *   for await (const seen of worker.analyze({ source, moduleId, fps: 15 })) { ... }
 *
 * What the supervisor does:
 * - If the worker dies (abort, segfault, out of memory, killed), every job it
 *   was running throws `VisionWorkerFailed` naming the signal or exit code,
 *   a new worker is started, and the next job runs on it.
 * - If a job goes quiet for `stallTimeoutMs` (a detector stuck in a loop
 *   never answers, and nothing inside the process can stop a native thread),
 *   the worker is killed and the same thing happens, with reason `stalled`.
 * - An ordinary failure (ffmpeg cannot open the file, the detector refuses
 *   its options, the detector panics) throws `VisionJobFailed` and leaves the
 *   worker running.
 *
 * Jobs on one worker share its fate: when it dies they all fail. Give each
 * feed its own worker when one feed's crash must not interrupt another's.
 *
 * A worker thread (`node:worker_threads`) would not do: a segfault or abort
 * in any thread ends the whole process. `scripts/spike-crash.ts` shows it.
 */
import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Observation } from "./detector.ts";
import type { FaultKind } from "./native.ts";
import type { AnalyzeProgress } from "./offline.ts";
import type { AnalyzeJob, FromWorker, ToWorker } from "./protocol.ts";

export type { AnalyzeJob } from "./protocol.ts";

/** The worker process died or had to be killed. It has been replaced. */
export class VisionWorkerFailed extends Error {
  readonly reason: "crashed" | "stalled" | "closed";
  readonly signal: NodeJS.Signals | null;
  readonly exitCode: number | null;
  /** The end of what the worker wrote to stderr. */
  readonly detail: string;
  constructor(
    reason: "crashed" | "stalled" | "closed",
    message: string,
    exit: { signal: NodeJS.Signals | null; exitCode: number | null; detail: string },
  ) {
    super(message);
    this.name = "VisionWorkerFailed";
    this.reason = reason;
    this.signal = exit.signal;
    this.exitCode = exit.exitCode;
    this.detail = exit.detail;
  }
}

/** The job failed; the worker is fine. `causeName` is the original error's name, e.g. `FfmpegFailed`. */
export class VisionJobFailed extends Error {
  readonly causeName: string;
  readonly code: string | undefined;
  constructor(causeName: string, message: string, code: string | undefined) {
    super(message);
    this.name = "VisionJobFailed";
    this.causeName = causeName;
    this.code = code;
  }
}

export type WorkerEvent =
  | { readonly type: "started"; readonly pid: number }
  | {
      readonly type: "exited";
      readonly pid: number;
      readonly reason: "crashed" | "stalled" | "closed";
      readonly signal: NodeJS.Signals | null;
      readonly exitCode: number | null;
      readonly failedJobs: number;
    };

export interface VisionWorkerOptions {
  /** Kill the worker when a job has reported nothing for this long. Defaults to 30 seconds. */
  readonly stallTimeoutMs?: number;
  /** Extra environment for the worker. */
  readonly env?: Readonly<Record<string, string>>;
  /** Worker starts and exits, for logs. */
  readonly onEvent?: (event: WorkerEvent) => void;
}

export interface AnalyzeCallOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: AnalyzeProgress) => void;
  /** A name for this job in error messages, e.g. the feed id. */
  readonly label?: string;
}

export interface VisionWorker {
  /** The offline pass (`analyzeRecording`), run in the worker. */
  analyze(job: AnalyzeJob, options?: AnalyzeCallOptions): AsyncGenerator<Observation, void, void>;
  /** Makes the worker fail on purpose (it needs `SC_VISION_ALLOW_FAULTS=1` in `env`). For tests. */
  fault(kind: FaultKind): void;
  /** Stops the worker. Jobs still running fail with reason `closed`. */
  close(): Promise<void>;
  /** How many worker processes have been started so far. */
  readonly starts: number;
  readonly pid: number | undefined;
}

interface JobState {
  readonly child: ChildProcess;
  readonly label: string;
  readonly queue: Observation[];
  readonly onProgress: ((progress: AnalyzeProgress) => void) | undefined;
  wake: (() => void) | undefined;
  finished: boolean;
  error: Error | undefined;
  lastHeard: number;
}

const workerPath = fileURLToPath(new URL("./worker.ts", import.meta.url));

export const startVisionWorker = (options: VisionWorkerOptions = {}): VisionWorker => {
  const stallTimeoutMs = options.stallTimeoutMs ?? 30_000;
  const jobs = new Map<string, JobState>();
  const ready = new WeakSet<ChildProcess>();
  const stalled = new WeakMap<ChildProcess, string>();
  const exits = new Set<Promise<void>>();
  let child: ChildProcess | undefined;
  let closed = false;
  let starts = 0;

  const settle = (job: JobState, error?: Error) => {
    if (error) job.error ??= error;
    else job.finished = true;
    job.wake?.();
  };

  const start = (): ChildProcess => {
    // execArgv is emptied so a test runner's own flags do not reach the
    // worker. Node 26 runs the .ts entry directly.
    const started = fork(workerPath, [], {
      execArgv: [],
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "inherit", "pipe", "ipc"],
    });
    starts += 1;
    child = started;
    let stderr = "";
    started.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });

    started.on("message", (message: FromWorker) => {
      if (message.type === "ready") {
        ready.add(started);
        options.onEvent?.({ type: "started", pid: message.pid });
        return;
      }
      const job = jobs.get(message.id);
      if (!job || job.child !== started) return;
      job.lastHeard = Date.now();
      switch (message.type) {
        case "observation":
          job.queue.push(message.observation);
          job.wake?.();
          break;
        case "progress":
          job.onProgress?.(message.progress);
          break;
        case "done":
          settle(job);
          break;
        case "error":
          settle(job, new VisionJobFailed(message.name, `${job.label}: ${message.message}`, message.code));
          break;
      }
    });

    exits.add(
      new Promise<void>((resolve) => {
        const gone = (exitCode: number | null, signal: NodeJS.Signals | null, spawnError?: Error) => {
          if (child === started) child = undefined;
          const stalledJob = stalled.get(started);
          const reason = closed ? "closed" : stalledJob !== undefined ? "stalled" : "crashed";
          const how = spawnError
            ? `could not be started (${spawnError.message})`
            : reason === "stalled"
              ? `was killed because ${stalledJob} reported nothing for ${stallTimeoutMs} ms`
              : reason === "closed"
                ? "was closed"
                : signal
                  ? `died (${signal})`
                  : `exited (code ${exitCode})`;
          let failedJobs = 0;
          for (const job of jobs.values()) {
            if (job.child !== started || job.finished || job.error) continue;
            failedJobs += 1;
            settle(
              job,
              new VisionWorkerFailed(reason, `${job.label}: the vision worker ${how}`, { signal, exitCode, detail: stderr.trim() }),
            );
          }
          options.onEvent?.({ type: "exited", pid: started.pid ?? -1, reason, signal, exitCode, failedJobs });
          // Replace it straight away, unless it never got as far as starting
          // (then the next job tries again, instead of a tight loop here).
          if (!closed && ready.has(started)) start();
          resolve();
        };
        started.once("exit", (code, signal) => gone(code, signal));
        started.once("error", (error) => gone(null, null, error));
      }),
    );
    return started;
  };

  const post = (to: ChildProcess, message: ToWorker) => {
    if (to.connected) to.send(message);
  };

  // A job that has gone quiet takes the worker down with it.
  const watchdog = setInterval(
    () => {
      const now = Date.now();
      for (const [, job] of jobs) {
        if (job.finished || job.error || now - job.lastHeard < stallTimeoutMs) continue;
        if (!stalled.has(job.child)) {
          stalled.set(job.child, job.label);
          job.child.kill("SIGKILL");
        }
      }
    },
    Math.max(50, Math.min(1000, stallTimeoutMs / 4)),
  );
  watchdog.unref();

  async function* analyze(job: AnalyzeJob, call: AnalyzeCallOptions = {}): AsyncGenerator<Observation, void, void> {
    if (closed) throw new Error("the vision worker is closed");
    call.signal?.throwIfAborted();
    const target = child ?? start();
    const id = randomUUID();
    const state: JobState = {
      child: target,
      label: call.label ?? `job ${id.slice(0, 8)}`,
      queue: [],
      onProgress: call.onProgress,
      wake: undefined,
      finished: false,
      error: undefined,
      lastHeard: Date.now(),
    };
    jobs.set(id, state);
    const onAbort = () => settle(state, call.signal?.reason instanceof Error ? call.signal.reason : new Error("aborted"));
    call.signal?.addEventListener("abort", onAbort, { once: true });
    post(target, { type: "analyze", id, job });
    try {
      for (;;) {
        // Observations that arrived before a failure are still delivered.
        const next = state.queue.shift();
        if (next) yield next;
        else if (state.error) throw state.error;
        else if (state.finished) return;
        else
          await new Promise<void>((resolve) => {
            state.wake = resolve;
          });
      }
    } finally {
      call.signal?.removeEventListener("abort", onAbort);
      jobs.delete(id);
      // Stopped early or aborted: tell the worker to stop its ffmpeg.
      if (!state.finished && !(state.error instanceof VisionWorkerFailed)) post(target, { type: "cancel", id });
    }
  }

  return {
    analyze,
    fault: (kind) => post(child ?? start(), { type: "fault", kind }),
    close: async () => {
      closed = true;
      clearInterval(watchdog);
      const current = child;
      if (current) {
        if (current.connected) current.disconnect();
        const timer = setTimeout(() => current.kill("SIGKILL"), 2000);
        await Promise.all(exits);
        clearTimeout(timer);
      }
      await Promise.all(exits);
    },
    get starts() {
      return starts;
    },
    get pid() {
      return child?.pid;
    },
  };
};
