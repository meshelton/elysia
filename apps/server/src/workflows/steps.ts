/**
 * A workflow's steps (Effect calls them activities), made the way every
 * workflow here wants them.
 *
 * What the engine does with a step:
 *
 * - It runs the step and stores what it returned. From then on the step is
 *   never run again for that run of the workflow: when the workflow's code is
 *   replayed (after a wait, or after a restart) the stored answer is handed
 *   back instead.
 * - A step that was in the middle of its work when the process died has no
 *   stored answer, so it runs again from its start. **A step must therefore
 *   be safe to do twice**: commands carry an idempotency key, files go to the
 *   same bucket key.
 * - A step is found again by its name, so a name must be the same on every
 *   replay and unique within the run (`measure/<track id>`, `look/3`).
 *
 * What `step` adds:
 *
 * - **What is stored is fit to store.** The answer is whatever the step
 *   returns, so a step returns keys and numbers and never a signed link or a
 *   token: it signs what it needs while it runs. A failure is stored too (it
 *   is what the run shows as its reason), so it is cut down to one line with
 *   link signatures removed. The whole error goes to the server log.
 * - **Trying again.** `attempts` runs the work again after a pause when it
 *   fails. These tries are not stored: after a restart they start over.
 * - **Failing parks the run.** The workflows are marked `SuspendOnFailure`, so
 *   a step that ends in failure does not end the run. The run stops there,
 *   shows as failed, and an admin continues it (the failed step runs again)
 *   or abandons it (`runs.ts`).
 */
import { redactLinks } from "@smash-clips/clipper";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Activity from "effect/workflow/Activity";

/** A step gave up. `message` is one line that is safe to store and to show an admin. */
export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  step: Schema.String,
  message: Schema.String,
}) {}

const MAX_REASON = 300;

/** An error as one short line, without the signatures of any links in it. */
export const safeReason = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause) as { readonly _tag?: unknown; readonly message?: unknown; readonly reason?: unknown };
  const said =
    typeof error === "object" && error !== null
      ? [error._tag, error.message ?? error.reason].filter((part) => typeof part === "string" && part !== "").join(": ")
      : String(error);
  const line = redactLinks(said || "unexpected error").replace(/\s+/g, " ").trim();
  return line.length > MAX_REASON ? `${line.slice(0, MAX_REASON - 1)}…` : line;
};

/**
 * Which try at the whole job this run is. Every workflow's payload carries
 * it next to the id of the thing the run is about. It is absent on the first
 * run, which is the one events and requests start; an admin's "restart"
 * starts a run with the next number (`runs.ts`).
 */
export const Attempt = Schema.optionalKey(Schema.Int);

/**
 * A run's key: the id of the thing it is about, so that starting the work
 * for the same thing twice is the same run, and the attempt when there is
 * one, so that a restart is a run of its own with nothing stored.
 */
export const runKey = (id: string, attempt: number | undefined): string =>
  attempt === undefined || attempt === 0 ? id : `${id}#${attempt}`;

/**
 * Called around every step: `before` when its work is about to start, `after`
 * when the work is done and its answer has not been stored yet. They do
 * nothing unless a layer provides others. The durability tests use them to
 * stop the server at exactly those two points of each step.
 */
export interface StepHooks {
  readonly before: (step: string) => Effect.Effect<void>;
  readonly after: (step: string) => Effect.Effect<void>;
}

export const StepHooks = Context.Reference<StepHooks>("SmashClips.StepHooks", {
  defaultValue: () => ({ before: () => Effect.void, after: () => Effect.void }),
});

export interface StepOptions<Success extends Schema.Top, R> {
  /** Stable across replays and unique within the run. */
  readonly name: string;
  /** What the step returns, as it is stored. Nothing secret, nothing that expires. */
  readonly success: Success;
  readonly execute: Effect.Effect<Success["Type"], unknown, R>;
  /** How many times the work is tried before the step fails. Default 1. */
  readonly attempts?: number;
  /** The pause before try number `next` (2, 3, …). Default: 2 s, 4 s, 8 s, … up to a minute. */
  readonly retryDelay?: (next: number) => Duration.Input;
}

const defaultDelay = (next: number): Duration.Input => Duration.seconds(Math.min(60, 2 ** (next - 1)));

/** One step of a workflow. Use it with `yield*` inside the workflow's body. */
export const step = <Success extends Schema.Top, R>(options: StepOptions<Success, R>) => {
  const attempts = Math.max(1, options.attempts ?? 1);
  const delay = options.retryDelay ?? defaultDelay;
  const execute: Effect.Effect<Success["Type"], StepFailed, R> = Effect.gen(function* () {
    const hooks = yield* StepHooks;
    yield* hooks.before(options.name);
    for (let attempt = 1; ; attempt++) {
      const exit = yield* Effect.exit(options.execute);
      if (Exit.isSuccess(exit)) {
        yield* hooks.after(options.name);
        return exit.value;
      }
      // Shutting down, or the engine is parking the run: not a failure of the work.
      if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.failCause(exit.cause as Cause.Cause<never>);
      if (attempt >= attempts) {
        yield* Effect.logError(`workflow step ${options.name} failed`, exit.cause);
        return yield* new StepFailed({ step: options.name, message: safeReason(exit.cause) });
      }
      yield* Effect.logWarning(`workflow step ${options.name} failed and will be tried again: ${safeReason(exit.cause)}`);
      yield* Effect.sleep(delay(attempt + 1));
    }
  });
  return Activity.make({ name: options.name, success: options.success, error: StepFailed, execute });
};
