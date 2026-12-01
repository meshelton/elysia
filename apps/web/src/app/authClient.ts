/**
 * Sign-in, sign-up and sign-out, through BetterAuth's React client. The API
 * serves BetterAuth under `/api/auth` on this origin (the client's default),
 * and signing in sets the session cookie the rest of the API reads.
 *
 * These wrappers exist so pages get one plain result shape and never have to
 * know BetterAuth's: a call either worked or failed with a sentence to show.
 */
import { INVITE_HEADER } from "@smash-clips/core";
import { createAuthClient } from "better-auth/react";

const client = createAuthClient();

export type AuthResult = { readonly ok: true } | { readonly ok: false; readonly message: string };

type ClientError = { readonly message?: string | undefined; readonly status?: number; readonly statusText?: string };

const NETWORK = "Could not reach the server. Check your connection and try again.";

/**
 * BetterAuth resolves with `{ error }` when the server refuses and may throw
 * when the network fails. Both become a message; the server's own words are
 * kept when it sent any, because they say what to fix ("Invalid email or
 * password", "This invite has expired").
 */
const settle = async (
  call: () => Promise<{ readonly error: ClientError | null }>,
  fallback: string,
): Promise<AuthResult> => {
  try {
    const { error } = await call();
    if (error === null) return { ok: true };
    if (error.message !== undefined && error.message !== "") return { ok: false, message: error.message };
    // Status 0 or none: the request never got an answer.
    return { ok: false, message: error.status ? `${fallback} (error ${error.status})` : NETWORK };
  } catch {
    return { ok: false, message: NETWORK };
  }
};

export const signIn = (input: { email: string; password: string }): Promise<AuthResult> =>
  settle(() => client.signIn.email({ email: input.email, password: input.password }), "Sign-in failed");

/** Sign-up is invite-only: the server refuses the request unless the invite token rides along in `INVITE_HEADER`. */
export const signUp = (input: { name: string; email: string; password: string; inviteToken: string }): Promise<AuthResult> =>
  settle(
    () =>
      client.signUp.email(
        { name: input.name, email: input.email, password: input.password },
        { headers: { [INVITE_HEADER]: input.inviteToken } },
      ),
    "Sign-up failed",
  );

export const signOut = (): Promise<AuthResult> => settle(() => client.signOut(), "Sign-out failed");
