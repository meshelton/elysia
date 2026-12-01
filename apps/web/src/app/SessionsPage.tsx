import type { SessionSummary } from "@smash-clips/core";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { run } from "../api.ts";
import { paths } from "../routes.ts";
import { useAuth } from "./auth.tsx";
import { describeError, isUnauthorized } from "./errors.ts";
import { clipCountLabel, formatDuration, formatStartedAt, statusLabel } from "./format.ts";

type Load =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly sessions: ReadonlyArray<SessionSummary> };

function SessionRow({ session }: { session: SessionSummary }) {
  return (
    <li>
      <Link to={paths.session(session.id)}>
        <strong>{session.title}</strong>
        <span className="muted">
          {" "}
          <time dateTime={session.startedAt}>{formatStartedAt(session.startedAt)}</time>
          {session.status === "ready" && session.duration !== undefined && ` · ${formatDuration(session.duration)}`}
          {` · ${clipCountLabel(session.clipCount)}`}
        </span>
        {session.status !== "ready" && <span className="badge">{statusLabel(session.status)}</span>}
      </Link>
    </li>
  );
}

/** Every session, newest first: the API already returns them in that order. */
export function SessionsPage() {
  const { refresh: refreshAuth } = useAuth();
  const [load, setLoad] = useState<Load>({ status: "loading" });
  // Bumped by "Refresh" and "Try again" to fetch the list again.
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    // If the page goes away (or reloads) before the answer arrives, drop the answer.
    let current = true;
    setLoad({ status: "loading" });
    run((api) => api.sessions.list()).then(
      (sessions) => {
        if (current) setLoad({ status: "ready", sessions });
      },
      (error: unknown) => {
        if (!current) return;
        setLoad({ status: "error", message: describeError(error) });
        // The session ended while the page was open: re-check, and the guard sends them to sign in.
        if (isUnauthorized(error)) void refreshAuth();
      },
    );
    return () => {
      current = false;
    };
  }, [attempt, refreshAuth]);

  return (
    <section aria-labelledby="sessions-title">
      <div className="row-between">
        <h1 id="sessions-title">Sessions</h1>
        <button type="button" onClick={reload} disabled={load.status === "loading"}>
          Refresh
        </button>
      </div>
      {load.status === "loading" && <p role="status">Loading sessions…</p>}
      {load.status === "error" && (
        <div role="alert">
          <p className="error">Could not load the sessions. {load.message}</p>
          <button type="button" onClick={reload}>
            Try again
          </button>
        </div>
      )}
      {load.status === "ready" && load.sessions.length === 0 && <p className="muted">No sessions yet.</p>}
      {load.status === "ready" && load.sessions.length > 0 && (
        <ul className="session-list">
          {load.sessions.map((session) => (
            <SessionRow key={session.id} session={session} />
          ))}
        </ul>
      )}
    </section>
  );
}
