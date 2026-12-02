import type { LiveStatus, Match } from "@smash-clips/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { run } from "../../api.ts";
import { MatchCuts } from "../viewer/MatchCuts.tsx";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { apiErrorMessage } from "./errors.ts";
import { useNow } from "./hooks.ts";
import { CLIP_KEY, isClipShortcut, keyPressOf } from "./keyboard.ts";
import { formatClock, matchInProgress, matchRunningSeconds, matchStartMs } from "./time.ts";

/** How long "Marker saved" stays up. */
const CONFIRMATION_MS = 5000;

type Notice = { readonly kind: "done" | "failed"; readonly text: string };

/**
 * What the night is made of besides the video: markers ("Clip that!"),
 * matches, and for admins the end of the night.
 */
export function LiveControls(props: {
  session: LiveStatus["session"];
  isAdmin: boolean;
  now: () => number;
  pollMs: number;
  /** Called once the server has ended the night. */
  onNightEnded: () => void;
}) {
  const { session, isAdmin, now, pollMs, onNightEnded } = props;
  const [notice, setNotice] = useState<Notice>();
  const [clipping, setClipping] = useState(false);
  // The match being played, and when this page learned of it.
  const [match, setMatch] = useState<{ value: Match; learnedAtMs: number }>();
  // Every match of the night, for the ones that have been cut and can be played.
  const [matches, setMatches] = useState<ReadonlyArray<Match>>([]);
  const [matchBusy, setMatchBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string>();
  // Counts this page's own match changes, so an older answer from the poll
  // below cannot undo one.
  const matchChanges = useRef(0);
  const sessionId = session?.id;

  useEffect(() => {
    if (notice?.kind !== "done") return;
    const timer = setTimeout(() => setNotice(undefined), CONFIRMATION_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  // Someone else may start or end a match. The session's own record is the
  // only place that says so, so it is read on the same beat as the status.
  useEffect(() => {
    if (sessionId === undefined) return;
    let current = true;
    const read = async () => {
      const before = matchChanges.current;
      try {
        const detail = await run((api) => api.sessions.get({ params: { sessionId } }));
        if (!current) return;
        setMatches(detail.matches ?? []);
        if (before !== matchChanges.current) return;
        const playing = matchInProgress(detail.matches);
        setMatch((known) =>
          playing === undefined
            ? undefined
            : known?.value.id === playing.id
              ? known
              : { value: playing, learnedAtMs: now() },
        );
      } catch {
        // Not being able to read it is not worth a message: the buttons still work.
      }
    };
    void read();
    const timer = setInterval(() => void read(), pollMs);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [sessionId, pollMs, now]);

  const clipThat = useCallback(async () => {
    setClipping(true);
    try {
      const marker = await run((api) => api.live.clipThat({ payload: {} }));
      setNotice({ kind: "done", text: `Marker saved at ${formatClock(marker.at)}.` });
    } catch (error) {
      setNotice({ kind: "failed", text: `The marker was not saved. ${apiErrorMessage(error)}` });
    } finally {
      setClipping(false);
    }
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // While the "stop for the night" question is up, keys belong to it.
      if (confirming || event.defaultPrevented || !isClipShortcut(keyPressOf(event))) return;
      void clipThat();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [clipThat, confirming]);

  const changeMatch = async (call: () => Promise<Match>, failed: string) => {
    setMatchBusy(true);
    try {
      const changed = await call();
      matchChanges.current += 1;
      setMatch(changed.endedAt === undefined ? { value: changed, learnedAtMs: now() } : undefined);
      setNotice(undefined);
    } catch (error) {
      setNotice({ kind: "failed", text: `${failed} ${apiErrorMessage(error)}` });
    } finally {
      setMatchBusy(false);
    }
  };

  const stopForTheNight = async () => {
    setStopping(true);
    setStopError(undefined);
    try {
      await run((api) => api.liveAdmin.end());
      onNightEnded();
    } catch (error) {
      setStopError(`The night was not stopped. ${apiErrorMessage(error)}`);
      setStopping(false);
      setConfirming(false);
    }
  };

  const tick = useNow(now, match !== undefined);
  const running =
    match === undefined
      ? undefined
      : matchRunningSeconds(matchStartMs(match.value, session?.startedAt, match.learnedAtMs), tick);

  return (
    <section className="live-panel" aria-label="Live controls">
      <div className="live-row">
        <button
          type="button"
          className="primary live-clip"
          onClick={() => void clipThat()}
          disabled={clipping}
          aria-keyshortcuts={CLIP_KEY}
          title={`Shortcut: ${CLIP_KEY.toUpperCase()}`}
        >
          Clip that!
        </button>
        <button
          type="button"
          disabled={matchBusy}
          onClick={() =>
            void changeMatch(
              () => run((api) => api.live.startMatch({ payload: {} })),
              "The match was not started.",
            )
          }
        >
          New match
        </button>
        {match && (
          <button
            type="button"
            disabled={matchBusy}
            onClick={() =>
              void changeMatch(
                () => run((api) => api.live.endMatch({ params: { matchId: match.value.id } })),
                "The match was not ended.",
              )
            }
          >
            End match
          </button>
        )}
        {isAdmin && (
          <button type="button" className="danger live-push" onClick={() => setConfirming(true)}>
            Stop for the night
          </button>
        )}
      </div>

      <p className="live-match">
        {running === undefined ? (
          <span className="live-muted">No match in progress</span>
        ) : (
          <>
            Match in progress{match?.value.mode ? ` (${match.value.mode})` : ""} ·{" "}
            <span className="live-clock" role="timer" aria-label="Match time">
              {formatClock(running)}
            </span>
          </>
        )}
      </p>

      <MatchCuts matches={matches} heading="Tonight's matches" />

      {/* One polite region that is always there, so screen readers announce what is put in it. */}
      <p role="status" className="live-done">
        {notice?.kind === "done" ? notice.text : ""}
      </p>
      {notice?.kind === "failed" && (
        <p role="alert" className="live-error">
          {notice.text}
        </p>
      )}
      {stopError && (
        <p role="alert" className="live-error">
          {stopError}
        </p>
      )}

      {confirming && (
        <ConfirmDialog
          title="Stop for the night?"
          confirmLabel={stopping ? "Stopping…" : "Stop for the night"}
          cancelLabel="Keep going"
          busy={stopping}
          onConfirm={() => void stopForTheNight()}
          onCancel={() => setConfirming(false)}
        >
          <p>
            This ends the recording and closes the room for everyone. It cannot be picked up again: joining
            afterwards starts a new session.
          </p>
        </ConfirmDialog>
      )}
    </section>
  );
}
