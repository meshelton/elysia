import { Id, type SessionDetail } from "@smash-clips/core";
import * as Schema from "effect/Schema";
import { useCallback, useEffect, useRef, useState } from "react";
import { runSignedIn } from "../../app/signedIn.ts";
import { paths } from "../../routes.ts";
import { errorMessage, isNotFound } from "./errors.ts";
import { type MediaState, onMediaError } from "./recovery.ts";
import { MatchCuts } from "./MatchCuts.tsx";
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
  // The videos' links expire. `media` follows the fetching of fresh ones, and
  // each fresh set bumps `mediaEpoch` so the videos load anew.
  const [media, setMedia] = useState<MediaState>({ kind: "ok" });
  const [mediaEpoch, setMediaEpoch] = useState(0);
  // Also in a ref: several videos fail in the same instant, and the second
  // must already see that the first started a refresh.
  const mediaNow = useRef<MediaState>({ kind: "ok" });
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const moveMedia = useCallback((next: MediaState) => {
    mediaNow.current = next;
    setMedia(next);
  }, []);

  /** Fetch the session again for fresh links, leaving the page (and everything set on it) as it is. */
  const refreshLinks = useCallback(async () => {
    if (!isId(sessionId)) return;
    moveMedia({ kind: "refreshing" });
    try {
      const session = await runSignedIn((api) => api.sessions.get({ params: { sessionId } }));
      if (!alive.current) return;
      setLoad({ state: "loaded", session });
      setMediaEpoch((n) => n + 1);
      moveMedia({ kind: "ok", refreshedAt: Date.now() });
    } catch (error) {
      if (!alive.current) return;
      if (isNotFound(error)) setLoad({ state: "notFound" });
      else moveMedia({ kind: "failed", message: `Could not get fresh video links. ${errorMessage(error)}` });
    }
  }, [sessionId, moveMedia]);

  const onVideoError = useCallback(() => {
    const decision = onMediaError(mediaNow.current, Date.now());
    if (decision === "refresh") void refreshLinks();
    else if (decision === "giveUp") moveMedia({ kind: "failed", message: "The video could not be loaded." });
  }, [refreshLinks, moveMedia]);

  useEffect(() => {
    // An address that is not an id cannot name a session; no need to ask.
    if (!isId(sessionId)) {
      setLoad({ state: "notFound" });
      return;
    }
    let cancelled = false;
    setLoad({ state: "loading" });
    runSignedIn((api) => api.sessions.get({ params: { sessionId } })).then(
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
      <div className="viewer-page">
        <p role="status">Loading session…</p>
      </div>
    );
  }
  if (load.state === "notFound") {
    return (
      <div className="viewer-page">
        {back}
        <h2>Session not found</h2>
        <p className="viewer-muted">It does not exist, or it was deleted.</p>
      </div>
    );
  }
  if (load.state === "error") {
    return (
      <div className="viewer-page">
        {back}
        <h2>Could not load the session</h2>
        <p className="viewer-error" role="alert">
          {load.message}
        </p>
        {retry}
      </div>
    );
  }

  const { session } = load;
  return (
    <div className="viewer-page">
      {back}
      <h2>{session.title}</h2>
      {session.status === "ready" ? (
        // Keyed by session, so going from one session to another starts clean.
        // Fresh links for the same session keep the key, and with it In, Out, the title and the layout.
        <Viewer
          key={session.id}
          session={session}
          deps={deps}
          media={media}
          mediaEpoch={mediaEpoch}
          onVideoError={onVideoError}
          onRetryMedia={() => void refreshLinks()}
        />
      ) : (
        <>
          <p role="status">{STATUS_TEXT[session.status]}</p>
          {retry}
          <MatchCuts
            matches={session.matches}
            heading="Matches so far"
            note="Each match below was cut on its own during the night, and can be watched now."
          />
        </>
      )}
    </div>
  );
}
