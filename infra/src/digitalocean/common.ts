import { isResolved } from "alchemy/Diff";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

/** True for the SDK's typed NotFound and for any untyped 404. */
export const isNotFound = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  const e = error as { _tag?: unknown; code?: unknown; status?: unknown };
  return e._tag === "NotFound" || e.code === 404 || e.status === 404;
};

/** Run a lookup, turning "not found" into undefined. */
export const orUndefinedIfMissing = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A | undefined, E, R> =>
  effect.pipe(Effect.catchIf(isNotFound, () => Effect.succeed(undefined)));

/** Run a delete, treating "not found" as already done. */
export const ignoreMissing = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<void, E, R> =>
  effect.pipe(
    Effect.asVoid,
    Effect.catchIf(isNotFound, () => Effect.void),
  );

/** Retry options: try again every `spacedMs`, at most `times` more times. */
export const poll = (spacedMs: number, times: number) => ({
  schedule: Schedule.spaced(`${spacedMs} millis`),
  times,
});

/**
 * True when a planned prop is known and differs from the deployed one.
 *
 * At plan time a prop fed by another resource may not be known yet. Such a
 * prop is treated as unchanged: a replace is only planned on a definite
 * difference, never on a guess, because replacing a server destroys it.
 */
export const changed = (planned: unknown, deployed: unknown): boolean =>
  isResolved(planned) && JSON.stringify(planned) !== JSON.stringify(deployed);
