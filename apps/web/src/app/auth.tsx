/**
 * Who is using the site. The answer comes from `api.account.me()`, not from
 * BetterAuth's own session: `me` is what carries the role, and it is the same
 * check every other API call goes through, so the shell and the API can never
 * disagree about whether someone is signed in.
 */
import type { User } from "@smash-clips/core";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { run } from "../api.ts";
import * as authClient from "./authClient.ts";
import { describeError, isForbidden, isUnauthorized } from "./errors.ts";
import { onSignInExpired } from "./signedIn.ts";

export type AuthState =
  | { readonly status: "loading" }
  /** `byChoice`: the user pressed sign-out, so sign-in should not send them back to the page they left. */
  | { readonly status: "signedOut"; readonly byChoice: boolean }
  | { readonly status: "signedIn"; readonly user: User }
  /** Signed in, but as a guest: guests only join a live room and have no archive access. */
  | { readonly status: "noAccess" }
  /** We could not find out (server down, network). Not the same as signed out. */
  | { readonly status: "error"; readonly message: string };

/** Ask the API who this is. Never rejects: every outcome is a state the shell can render. */
export const loadAuthState = (): Promise<AuthState> =>
  run((api) => api.account.me()).then(
    (user): AuthState => ({ status: "signedIn", user }),
    (error: unknown): AuthState =>
      isUnauthorized(error)
        ? { status: "signedOut", byChoice: false }
        : isForbidden(error)
          ? { status: "noAccess" }
          : { status: "error", message: describeError(error) },
  );

export type Auth = {
  readonly state: AuthState;
  /** Ask the API again, e.g. after signing in or when a call says the session has ended. */
  readonly refresh: () => Promise<AuthState>;
  readonly signOut: () => Promise<authClient.AuthResult>;
};

const AuthContext = createContext<Auth | undefined>(undefined);

export const useAuth = (): Auth => {
  const auth = useContext(AuthContext);
  if (auth === undefined) throw new Error("useAuth must be used inside <AuthProvider>");
  return auth;
};

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: "loading" });
  // Only the newest question's answer counts, so a slow early `me` cannot
  // overwrite the result of signing in or out after it.
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const ticket = ++latest.current;
    const next = await loadAuthState();
    if (ticket === latest.current) setState(next);
    return next;
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Some page's call was refused as signed out: find out for real. When the
  // sign-in is indeed gone, the guard sends the user to sign in and back.
  useEffect(() => onSignInExpired(() => void refresh()), [refresh]);

  const signOut = useCallback(async () => {
    const result = await authClient.signOut();
    if (result.ok) {
      latest.current++;
      setState({ status: "signedOut", byChoice: true });
    }
    return result;
  }, []);

  const auth = useMemo(() => ({ state, refresh, signOut }), [state, refresh, signOut]);
  return <AuthContext.Provider value={auth}>{children}</AuthContext.Provider>;
}
