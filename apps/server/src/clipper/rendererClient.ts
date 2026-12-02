/**
 * Calls the clip renderer (apps/renderer) and says how it went, in the three
 * ways the caller has to tell apart:
 *
 *   Rendered     the clip was made and uploaded.
 *   ClipFailed   ffmpeg failed on this clip. Rendering it somewhere else
 *                would fail the same way.
 *   Unavailable  the renderer could not be reached, turned the job away,
 *                broke, or stopped answering. That says nothing about the
 *                clip, so the caller renders it in-process instead.
 *
 * Plain promises and no Effect, so every path can be tested against a small
 * HTTP server. The token travels in one header and the job's links in the
 * body; neither is ever put in an outcome, which is what gets logged.
 */
import { parseLine, redactLinks, type RenderAnswer, type RenderJob } from "@smash-clips/clipper";

export type RendererOutcome =
  | { readonly _tag: "Rendered"; readonly result: RenderAnswer }
  | { readonly _tag: "ClipFailed"; readonly message: string; readonly detail?: string }
  | {
      readonly _tag: "Unavailable";
      /** `before`: no render was started. `during`: one was, and its result never came. */
      readonly stage: "before" | "during";
      readonly reason: string;
    };

export interface CallRendererOptions {
  /** The renderer's address, without `/render`. */
  readonly url: string;
  readonly token: string;
  readonly job: RenderJob;
  /** Aborting it stops the call, and with it the render: the renderer stops when its caller goes away. */
  readonly signal?: AbortSignal;
  /**
   * How long to wait for the renderer to start answering. A paused MicroVM
   * takes 6 to 14 seconds to resume (docs/spikes/microvm-renderer.md).
   */
  readonly connectTimeoutMs?: number;
  /** How long the answer may go quiet. The renderer writes a line every 5 seconds. */
  readonly stallTimeoutMs?: number;
  /**
   * How many times to ask when the renderer cannot be reached at all or
   * answers that it is not ready (404, 502, 503, 504). Default 2.
   */
  readonly attempts?: number;
  readonly retryDelayMs?: number;
  readonly onProgress?: (seconds: number) => void;
  readonly fetch?: typeof globalThis.fetch;
}

export const DEFAULT_CONNECT_TIMEOUT_MS = 60_000;
export const DEFAULT_STALL_TIMEOUT_MS = 60_000;

/** Statuses that mean "not ready yet" rather than "no". Worth one more try. */
const NOT_READY = new Set([404, 502, 503, 504]);

/** A short, safe description of an error body: its `error` field if it is JSON, else nothing. */
const saidBy = (body: string): string => {
  try {
    const parsed = JSON.parse(body) as { error?: unknown } | null;
    return typeof parsed?.error === "string" ? `: ${redactLinks(parsed.error).slice(0, 300)}` : "";
  } catch {
    return "";
  }
};

/** What a network failure was, without the address it was for. */
const describe = (error: unknown): string => {
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  const code = typeof cause?.code === "string" ? cause.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return redactLinks(code ? `${message} (${code})` : message);
};

interface Attempt {
  readonly outcome: RendererOutcome;
  readonly retry: boolean;
}

const unavailable = (stage: "before" | "during", reason: string, retry = false): Attempt => ({
  outcome: { _tag: "Unavailable", stage, reason },
  retry,
});

const once = async (options: CallRendererOptions): Promise<Attempt> => {
  const doFetch = options.fetch ?? globalThis.fetch;
  const connectMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const stallMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  // One controller ends the request for either reason: our caller stopped, or a timer ran out.
  const control = new AbortController();
  const stop = () => control.abort();
  options.signal?.addEventListener("abort", stop, { once: true });
  let timedOut: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  const allow = (ms: number, what: string) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = what;
      control.abort();
    }, ms);
  };

  try {
    let response: Response;
    allow(connectMs, `no answer in ${Math.round(connectMs / 1000)} s`);
    try {
      response = await doFetch(`${options.url}/render`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
          // A streamed answer: the gateway cuts a silent request at 125 seconds.
          accept: "application/x-ndjson",
        },
        body: JSON.stringify(options.job),
        signal: control.signal,
      });
    } catch (error) {
      options.signal?.throwIfAborted();
      return unavailable("before", timedOut ?? `could not connect: ${describe(error)}`, true);
    }

    if (response.status !== 200) {
      const body = await response.text().catch(() => "");
      options.signal?.throwIfAborted();
      if (response.status === 422) {
        // Only sent when the answer is not streamed, but it means the same.
        const line = parseLine(body);
        return {
          outcome: {
            _tag: "ClipFailed",
            message: line && "error" in line ? redactLinks(line.error) : "the renderer could not make the clip",
            ...(line && "error" in line && line.detail ? { detail: redactLinks(line.detail) } : {}),
          },
          retry: false,
        };
      }
      return unavailable("before", `the renderer answered ${response.status}${saidBy(body)}`, NOT_READY.has(response.status));
    }
    if (response.body === null) return unavailable("during", "the renderer's answer was empty");

    // Read the stream line by line. The last line decides.
    let pending = "";
    let last: ReturnType<typeof parseLine>;
    const take = (text: string) => {
      const line = parseLine(text);
      if (line === undefined) return;
      last = line;
      if ("progress" in line) options.onProgress?.(line.progress);
    };
    try {
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      for (;;) {
        allow(stallMs, `the renderer went quiet for ${Math.round(stallMs / 1000)} s`);
        const { done, value } = await reader.read();
        if (done) break;
        const lines = (pending + value).split("\n");
        pending = lines.pop() ?? "";
        lines.forEach(take);
      }
      take(pending);
    } catch (error) {
      options.signal?.throwIfAborted();
      return unavailable("during", timedOut ?? `the connection dropped: ${describe(error)}`);
    }

    if (last === undefined || "progress" in last) return unavailable("during", "the answer ended without a result");
    if ("result" in last) return { outcome: { _tag: "Rendered", result: last.result }, retry: false };
    if (last.kind === "render") {
      return {
        outcome: {
          _tag: "ClipFailed",
          message: redactLinks(last.error),
          ...(last.detail ? { detail: redactLinks(last.detail) } : {}),
        },
        retry: false,
      };
    }
    return unavailable("during", `the renderer failed (${last.kind}): ${redactLinks(last.error).slice(0, 300)}`);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
  }
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

/**
 * Sends the job and waits for the outcome. Rejects only when `signal` is
 * aborted; everything else that can go wrong is an outcome.
 */
export const callRenderer = async (options: CallRendererOptions): Promise<RendererOutcome> => {
  const attempts = Math.max(1, options.attempts ?? 2);
  for (let attempt = 1; ; attempt++) {
    options.signal?.throwIfAborted();
    const { outcome, retry } = await once(options);
    if (!retry || attempt >= attempts) return outcome;
    await sleep(options.retryDelayMs ?? 2000, options.signal);
  }
};
