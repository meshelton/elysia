import { Id, type SessionDetail } from "@smash-clips/core";
import * as Schema from "effect/Schema";
import { useEffect, useState } from "react";
import { run } from "../../api.ts";
import { paths } from "../../routes.ts";
import { errorMessage, isNotFound } from "./errors.ts";
import { Viewer, type ViewerDeps } from "./Viewer.tsx";
import "./viewer.css";

type Load =
  | { readonly state: "loading" }
  | { readonly state: "notFound" }
  | { readonly state: "error"; readonly message: string }
  | { readonly state: "loaded"; readonly session: SessionDetail };

const isId = Schema.is(Id);

/** A session that cannot be watched yet, in words. */
const STATUS_TEXT = {
  recording: "This session is still being recorded. It can be watched once the night has ended.",
  assembling: "This session is being put together. It will be ready to watch in a few minutes.",
} as const;

/** The session page in all its states: loading, not found, not ready yet, and the viewer itself. */
export function SessionView({ sessionId, deps }: { sessionId: string; deps: ViewerDeps }) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    // An address that is not an id cannot name a session; no need to ask.
    if (!isId(sessionId)) {
      setLoad({ state: "notFound" });
      return;
    }
    let cancelled = false;
    setLoad({ state: "loading" });
    run((api) => api.sessions.get({ params: { sessionId } })).then(
      (session) => {
        if (!cancelled) setLoad({ state: "loaded", session });
      },
      (error) => {
        if (cancelled) return;
        setLoad(isNotFound(error) ? { state: "notFound" } : { state: "error", message: errorMessage(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [sessionId, attempt]);

  const back = (
    <a href={paths.sessions} className="viewer-back">
      ← All sessions
    </a>
  );
  const retry = (
    <button type="button" onClick={() => setAttempt((n) => n + 1)}>
      Check again
    </button>
  );

  if (load.state === "loading") {
    return (
      <main className="viewer-page">
        <p role="status">Loading session…</p>
      </main>
    );
  }
  if (load.state === "notFound") {
    return (
      <main className="viewer-page">
        {back}
        <h2>Session not found</h2>
        <p className="viewer-muted">It does not exist, or it was deleted.</p>
      </main>
    );
  }
  if (load.state === "error") {
    return (
      <main className="viewer-page">
        {back}
        <h2>Could not load the session</h2>
        <p className="viewer-error" role="alert">
          {load.message}
        </p>
        {retry}
      </main>
    );
  }

  const { session } = load;
  return (
    <main className="viewer-page">
      {back}
      <h2>{session.title}</h2>
      {session.status === "ready" ? (
        // Keyed by session, so going from one session to another starts clean.
        <Viewer key={session.id} session={session} deps={deps} />
      ) : (
        <>
          <p role="status">{STATUS_TEXT[session.status]}</p>
          {retry}
        </>
      )}
    </main>
  );
}
