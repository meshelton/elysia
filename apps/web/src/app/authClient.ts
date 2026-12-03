/**
 * Sign-in, sign-up and sign-out, through BetterAuth's React client. The API
 * serves BetterAuth under `/api/auth` on this origin (the client's default),
 * and signing in sets the session cookie the rest of the API reads.
 *
 * These wrappers exist so pages get one plain result shape and never have to
 * know BetterAuth's: a call either worked or failed with a sentence to show.
 */
import { INVITE_COOKIE, INVITE_HEADER } from "@smash-clips/core";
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

/**
 * "Continue with Discord": leaves for Discord and comes back to `next`. With
 * an invite (signing up), its token goes in `INVITE_COOKIE` first, because
 * the return from Discord carries no header of ours; the server clears it.
 * Errors come back to `errorPage` as `?error=…&error_description=…`
 * (`discordError` reads them). Resolves only if leaving failed.
 */
export const signInWithDiscord = (input: { next: string; errorPage: string; inviteToken?: string }): Promise<AuthResult> => {
  if (input.inviteToken !== undefined) {
    const secure = location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${INVITE_COOKIE}=${encodeURIComponent(input.inviteToken)}; Path=/api/auth; Max-Age=600; SameSite=Lax${secure}`;
  }
  return settle(
    () => client.signIn.social({ provider: "discord", callbackURL: input.next, errorCallbackURL: input.errorPage }),
    "Could not start signing in with Discord",
  );
};

/** Adds Discord to the signed-in account, so either way of signing in reaches it. Errors come back to `errorPage`. */
export const linkDiscord = (input: { next: string; errorPage: string }): Promise<AuthResult> =>
  settle(
    () => client.linkSocial({ provider: "discord", callbackURL: input.next, errorCallbackURL: input.errorPage }),
    "Could not start linking Discord",
  );

/** Whether the signed-in account can already sign in with Discord. Undefined when it could not be told. */
export const hasDiscord = async (): Promise<boolean | undefined> => {
  try {
    const { data } = await client.listAccounts();
    return data ? data.some((account) => account.providerId === "discord") : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The sentence to show for an error a return from Discord brought back in
 * the address (`?error=<code>&error_description=<text>`), or undefined when
 * there is none. Our own refusals (an invite needed, used or expired) carry
 * their sentence; BetterAuth's codes are put in words here.
 */
export const discordError = (params: URLSearchParams): string | undefined => {
  const code = params.get("error");
  if (code === null || code === "") return undefined;
  const description = params.get("error_description");
  if (code === "INVITE_REQUIRED") {
    return "There is no account here for that Discord account yet. To make one, open an invite link from an admin and choose Continue with Discord there.";
  }
  if (code === "INVITE_INVALID") return description ?? "That invite is not valid any more. Ask an admin for a new one.";
  if (code === "account_not_linked") {
    return "That Discord account's email already has an account here. Sign in with your email and password, then use Link Discord at the top of the page.";
  }
  if (code === "account_already_linked_to_different_user") return "That Discord account already belongs to another account here.";
  if (code === "access_denied") return "Discord sign-in was cancelled.";
  return `Signing in with Discord did not work (${code}). Try again, or use your email and password.`;
};
