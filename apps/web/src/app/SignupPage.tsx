import { useState, type FormEvent } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
import { paths } from "../routes.ts";
import { useAuth } from "./auth.tsx";
import { discordError, signInWithDiscord, signUp } from "./authClient.ts";
import { useSignInOptions } from "./signInOptions.ts";

/** Must match the server's BetterAuth setting; BetterAuth's default minimum is 8. The server has the last word. */
const MIN_PASSWORD = 8;

export function SignupPage() {
  const { state, refresh } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  // The invite link is `/signup?invite=<token>` (see `paths.signup`).
  const inviteToken = params.get("invite") ?? "";
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const options = useSignInOptions();
  // A Discord sign-up that did not work comes back here with the reason in the address.
  const [error, setError] = useState<string | undefined>(() => discordError(params));
  const [busy, setBusy] = useState(false);

  if (state.status === "signedIn" || state.status === "noAccess") return <Navigate to={paths.sessions} replace />;

  if (inviteToken === "") {
    return (
      <main className="auth-page">
        <div className="card auth-card">
          <h1>You need an invite link</h1>
          <p>Accounts are by invitation. Ask an admin for an invite link and open it to sign up.</p>
          <p>
            Already have an account? <Link to={paths.login}>Sign in</Link>
          </p>
        </div>
      </main>
    );
  }

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    const result = await signUp({ name, email, password, inviteToken });
    if (!result.ok) {
      setError(result.message);
      setBusy(false);
      return;
    }
    // BetterAuth normally signs the new account in at once. If the server is
    // set up not to, the account still exists: send them to sign in.
    const next = await refresh();
    if (next.status === "signedOut") await navigate(paths.login, { replace: true });
    else if (next.status === "error") setError(`Your account was created, but: ${next.message}`);
    setBusy(false);
  };

  const onDiscord = async () => {
    setBusy(true);
    setError(undefined);
    const result = await signInWithDiscord({ next: paths.sessions, errorPage: paths.signup(inviteToken), inviteToken });
    if (!result.ok) {
      setError(result.message);
      setBusy(false);
    }
  };

  return (
    <main className="auth-page">
      <form className="card auth-card" onSubmit={(event) => void onSubmit(event)} aria-labelledby="signup-title">
        <h1 id="signup-title">Create your account</h1>
        {options.discord && (
          <>
            <button type="button" className="discord" disabled={busy} onClick={() => void onDiscord()}>
              Continue with Discord
            </button>
            <p className="muted small or">or with an email and password:</p>
          </>
        )}
        <label htmlFor="signup-name">Name</label>
        <input
          id="signup-name"
          type="text"
          autoComplete="name"
          required
          autoFocus
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <label htmlFor="signup-email">Email</label>
        <input
          id="signup-email"
          type="email"
          autoComplete="username"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <label htmlFor="signup-password">Password</label>
        <input
          id="signup-password"
          type="password"
          autoComplete="new-password"
          required
          minLength={MIN_PASSWORD}
          aria-describedby="signup-password-hint"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <p id="signup-password-hint" className="muted small">
          At least {MIN_PASSWORD} characters.
        </p>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Creating account…" : "Sign up"}
        </button>
        {error !== undefined && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <p className="muted small">
          Already have an account? <Link to={paths.login}>Sign in</Link>
        </p>
      </form>
    </main>
  );
}
