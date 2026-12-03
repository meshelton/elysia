import { useState, type FormEvent } from "react";
import { Navigate, useSearchParams } from "react-router";
import { paths } from "../routes.ts";
import { useAuth } from "./auth.tsx";
import { discordError, signIn, signInWithDiscord } from "./authClient.ts";
import { safeNext } from "./format.ts";
import { useSignInOptions } from "./signInOptions.ts";

export function LoginPage() {
  const { state, refresh } = useAuth();
  const [params] = useSearchParams();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const options = useSignInOptions();
  // A return from Discord that did not work lands here with the reason in the address.
  const [error, setError] = useState<string | undefined>(() => discordError(params));
  const [busy, setBusy] = useState(false);

  // Already signed in (or just now): go where they were headed.
  if (state.status === "signedIn" || state.status === "noAccess") {
    return <Navigate to={safeNext(params.get("next"), paths.sessions)} replace />;
  }

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    const result = await signIn({ email, password });
    if (!result.ok) {
      setError(result.message);
    } else {
      // The cookie is set; `me` now says who this is, and the redirect above fires.
      const next = await refresh();
      if (next.status === "error") setError(next.message);
      else if (next.status === "signedOut") setError("Signed in, but the server did not keep the session. Check that cookies are allowed for this site.");
    }
    setBusy(false);
  };

  const onDiscord = async () => {
    setBusy(true);
    setError(undefined);
    const result = await signInWithDiscord({ next: safeNext(params.get("next"), paths.sessions), errorPage: paths.login });
    // On success the page has already left for Discord.
    if (!result.ok) {
      setError(result.message);
      setBusy(false);
    }
  };

  return (
    <main className="auth-page">
      <form className="card auth-card" onSubmit={(event) => void onSubmit(event)} aria-labelledby="login-title">
        <h1 id="login-title">Smash Clips</h1>
        <label htmlFor="login-email">Email</label>
        <input
          id="login-email"
          type="email"
          autoComplete="username"
          required
          autoFocus
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <label htmlFor="login-password">Password</label>
        <input
          id="login-password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
        {options.discord && (
          <button type="button" className="discord" disabled={busy} onClick={() => void onDiscord()}>
            Continue with Discord
          </button>
        )}
        {error !== undefined && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <p className="muted small">No account? Ask an admin for an invite link.</p>
      </form>
    </main>
  );
}
