/**
 * One way for any page to say "the API no longer knows who I am".
 *
 * A sign-in can end while a page is open (it expired, or was ended from
 * another tab). The page only finds out when a call is refused with
 * `Unauthorized`. Pages make their signed-in calls through `runSignedIn`; the
 * shell (`AuthProvider`) listens, asks the API who this is, and its guard
 * sends the user to sign in and back to the same address afterwards.
 *
 * This is a plain module and not a React context so that feature pages work
 * (and are tested) without the shell around them: with nobody listening, a
 * report does nothing.
 */
import type * as Effect from "effect/Effect";
import { type ApiClient, run } from "../api.ts";
import { isUnauthorized } from "./errors.ts";

const listeners = new Set<() => void>();

/** Called whenever a signed-in call is refused as `Unauthorized`. Returns the function that stops listening. */
export const onSignInExpired = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Tell the shell when `error` is the API's `Unauthorized`. Any other error is ignored. */
export const reportApiError = (error: unknown): void => {
  if (!isUnauthorized(error)) return;
  for (const listener of [...listeners]) listener();
};

/**
 * `run` for calls that need a sign-in: the same result and the same
 * rejection, and an `Unauthorized` is also reported to the shell.
 *
 * Not for calls a signed-out visitor may make on purpose (the share page).
 */
export const runSignedIn = <A, E>(call: (api: ApiClient) => Effect.Effect<A, E>): Promise<A> =>
  run(call).catch((error: unknown) => {
    reportApiError(error);
    throw error;
  });
