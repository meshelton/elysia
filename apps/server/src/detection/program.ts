/**
 * Running a game module's detector program (DECISIONS.md D47).
 *
 * A detector is a program of its own, run as a child process: a crash in
 * its native code ends that process and nothing else (D35's reason for a
 * supervised child). It prints one observation per line as JSON; this
 * reads them as they come and hands them on in batches. Nothing here knows
 * any game: what to run comes from the module's `detector` description and
 * the `DETECTORS` setting.
 */
import type { AssembledTrack, DetectorDescription, GameModule, Observation } from "@smash-clips/core";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

/** The detector could not be started, or stopped with an error. `message` is one line, safe to store. */
export class DetectorFailed extends Data.TaggedError("DetectorFailed")<{ readonly message: string }> {}

/** A module's detector, ready to run: its description and the program found for it. */
export interface Detector {
  readonly moduleId: string;
  readonly program: string;
  readonly description: DetectorDescription;
}

/** The module's detector when it has one and a program is configured for it. */
export const detectorFor = (
  modules: ReadonlyArray<GameModule>,
  programs: Readonly<Record<string, string>>,
  moduleId: string | undefined,
): Detector | undefined => {
  if (moduleId === undefined) return undefined;
  const module = modules.find((each) => each.id === moduleId);
  const program = programs[moduleId];
  if (module?.detector === undefined || module.detection === undefined || program === undefined) return undefined;
  return { moduleId, program, description: module.detector };
};

/** One line of a detector's output as an observation, or undefined for a line that is not one. */
export const parseObservationLine = (line: string): Observation | undefined => {
  const text = line.trim();
  if (text === "" || !text.startsWith("{")) return undefined;
  try {
    const value = JSON.parse(text) as { kind?: unknown; at?: unknown; data?: unknown };
    if (typeof value.kind !== "string" || typeof value.at !== "number" || !Number.isFinite(value.at)) return undefined;
    const data = typeof value.data === "object" && value.data !== null && !Array.isArray(value.data) ? value.data : {};
    return { kind: value.kind, at: value.at, data: data as Observation["data"] };
  } catch {
    return undefined;
  }
};

/** Whether an observation is worth sending, by the module's list of kinds. */
export const isRecorded = (description: DetectorDescription, observation: Observation): boolean =>
  description.recordedKinds === undefined || description.recordedKinds.includes(observation.kind);

/**
 * What a night's recordings give a detector: the game feed's picture and,
 * when its sound was recorded as a file of its own, that file. The picture
 * is the game track with a picture that was recorded longest (`lengths`, in
 * seconds, by track id; most nights have one game feed, and a feed that was
 * restarted leaves a short one behind), the earliest of equals. Its sound
 * is the game track with no picture labelled "<picture's label> audio" (the
 * relay's naming) that starts nearest to it, unless the picture's own file
 * has sound. Undefined when the night has no game picture.
 */
export const offlineFeedOf = (
  tracks: ReadonlyArray<AssembledTrack>,
  lengths: ReadonlyMap<string, number> = new Map(),
): { readonly picture: AssembledTrack; readonly sound?: AssembledTrack } | undefined => {
  const pictures = tracks
    .filter((track) => track.kind === "game" && track.width !== undefined)
    .toSorted((a, b) => (lengths.get(b.trackId) ?? 0) - (lengths.get(a.trackId) ?? 0) || a.offset - b.offset);
  const picture = pictures[0];
  if (picture === undefined) return undefined;
  if (picture.hasAudio) return { picture };
  const sound = tracks
    .filter((track) => track.kind === "game" && track.width === undefined && track.hasAudio && track.label === `${picture.label} audio`)
    .toSorted((a, b) => Math.abs(a.offset - picture.offset) - Math.abs(b.offset - picture.offset))[0];
  return sound === undefined ? { picture } : { picture, sound };
};

/** Keeps the last few lines a program wrote to standard error. */
const tail = (lines = 8) => {
  const kept: Array<string> = [];
  return {
    add: (line: string) => {
      if (line.trim() === "") return;
      kept.push(line.trim());
      if (kept.length > lines) kept.shift();
    },
    last: () => kept.at(-1),
    text: () => kept.join("\n"),
  };
};

/** A link's signature and query, which must not end up in a stored message. */
const withoutQueries = (text: string): string => text.replace(/(https?:\/\/[^\s?"']+)\?[^\s"']*/g, "$1?…");

export interface RunOptions<E, R> {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** The program's standard input: nothing, or a pipe that `onStart` connects to something. Default nothing. */
  readonly stdin?: "ignore" | "pipe";
  /** Observations are handed on in batches of at most this many. Default 200. */
  readonly batch?: number;
  /** Hand on what has been gathered after this many milliseconds, however few. Default: only when the batch is full and at the end. */
  readonly flushAfterMs?: number;
  /** Called with each batch, one at a time, in order. */
  readonly onObservations: (batch: ReadonlyArray<Observation>) => Effect.Effect<void, E, R>;
  /** Each line the program writes to standard error, for the log. */
  readonly onLog?: (line: string) => void;
  /** Told the child as soon as it exists (to watch it or kill it from outside). */
  readonly onStart?: (child: ChildProcess) => void;
}

export interface RunResult {
  /** Lines that were observations. */
  readonly observations: number;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

/**
 * Runs a detector program to its end, handing on its observations as they
 * come. Fails with `DetectorFailed` when it cannot start or ends with an
 * error (a non-zero exit, or killed by a signal); the observations handed
 * on before that stay handed on. Interrupting the caller kills the program
 * and waits until it is gone.
 */
export const runDetectorProgram = <E, R>(options: RunOptions<E, R>): Effect.Effect<RunResult, DetectorFailed | E, R> =>
  Effect.gen(function* () {
    const errors = tail();
    const child = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          spawn(options.command, [...options.args], {
            stdio: [options.stdin ?? "ignore", "pipe", "pipe"],
          }),
        catch: (cause) => new DetectorFailed({ message: `could not start ${options.command}: ${String(cause)}` }),
      }),
      (child) =>
        Effect.promise(
          () =>
            new Promise<void>((done) => {
              if (child.exitCode !== null || child.signalCode !== null) return done();
              child.once("close", () => done());
              child.kill("SIGKILL");
            }),
        ),
    );
    options.onStart?.(child);
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolve) => {
      child.once("error", (error) => resolve({ code: null, signal: null, error }));
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    createInterface({ input: child.stderr! }).on("line", (line) => {
      errors.add(line);
      options.onLog?.(line);
    });
    const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();

    const size = Math.max(1, options.batch ?? 200);
    let pending: Array<Observation> = [];
    let firstPendingAt = 0;
    let count = 0;
    const flush = Effect.suspend(() => {
      if (pending.length === 0) return Effect.void;
      const batch = pending;
      pending = [];
      return options.onObservations(batch);
    });
    const take = (line: string) => {
      const observation = parseObservationLine(line);
      if (observation === undefined) return;
      if (pending.length === 0) firstPendingAt = Date.now();
      pending.push(observation);
      count += 1;
    };
    for (;;) {
      const next = lines.next();
      // With a time limit on gathering, a line that does not come in time hands on what there is.
      const wait =
        options.flushAfterMs !== undefined && pending.length > 0 ? Math.max(0, firstPendingAt + options.flushAfterMs - Date.now()) : undefined;
      let line =
        wait === undefined
          ? yield* Effect.promise(() => next)
          : yield* Effect.promise(() => Promise.race([next, new Promise<"late">((resolve) => setTimeout(() => resolve("late"), wait))]));
      if (line === "late") {
        yield* flush;
        line = yield* Effect.promise(() => next);
      }
      if (line.done) break;
      take(line.value);
      if (pending.length >= size) yield* flush;
    }
    yield* flush;
    const end = yield* Effect.promise(() => exited);
    if (end.error !== undefined) return yield* new DetectorFailed({ message: `could not run ${options.command}: ${end.error.message}` });
    if (end.code !== 0) {
      const said = withoutQueries(errors.last() ?? "");
      const how = end.signal !== null ? `was killed by ${end.signal}` : `stopped with exit code ${end.code}`;
      return yield* new DetectorFailed({ message: `the detector ${how}${said === "" ? "" : `: ${said}`}`.slice(0, 280) });
    }
    return { observations: count, exitCode: end.code, signal: end.signal };
  }).pipe(Effect.scoped);
