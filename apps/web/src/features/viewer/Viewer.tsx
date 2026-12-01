import type { ClipSummary, Id, Marker, SessionDetail, TrackView } from "@smash-clips/core";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { runSignedIn } from "../../app/signedIn.ts";
import { buildLayout, buildRequest, pollClip, validateClip } from "./clip.ts";
import { ClipList } from "./ClipList.tsx";
import { SessionClock } from "./clock.ts";
import { errorMessage, isUnauthorized } from "./errors.ts";
import { keyAction } from "./keyboard.ts";
import { Matches } from "./Matches.tsx";
import {
  type CamState,
  forgetLayout,
  initialCams,
  loadLayout,
  type Placement,
  parseSavedLayout,
  saveLayout,
  toSavedLayout,
} from "./placement.ts";
import type { CreatePlayer } from "./player.ts";
import type { MediaState } from "./recovery.ts";
import { Stage } from "./Stage.tsx";
import { formatTime } from "./time.ts";
import { Timeline, TimeReadout } from "./Timeline.tsx";
import { useClock } from "./useClock.ts";

/** What the page needs from outside. Tests swap these; the real ones are in `index.tsx`. */
export interface ViewerDeps {
  readonly createPlayer: CreatePlayer;
  /** How often a rendering clip is asked about, in milliseconds. */
  readonly pollMs: number;
  /** How long a rendering clip is asked about before the page says it is taking too long. Default: 20 minutes. */
  readonly pollLimitMs?: number;
}

const RATES = [0.25, 0.5, 1, 1.5, 2];

const newestFirst = (clips: ReadonlyArray<ClipSummary>): ClipSummary[] =>
  [...clips].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

function PlayButton({ clock }: { clock: SessionClock }) {
  useClock(clock);
  return (
    <button type="button" className="viewer-play" title="Shortcut: space" onClick={() => clock.toggle()}>
      {clock.paused() ? "▶ Play" : "❚❚ Pause"}
    </button>
  );
}

function RateSelect({ clock }: { clock: SessionClock }) {
  useClock(clock);
  const rate = clock.rate();
  return (
    <label className="viewer-rate">
      Speed{" "}
      <select value={rate} onChange={(event) => clock.setRate(Number(event.target.value))}>
        {/* The video's own menu may pick a speed that is not in this list. */}
        {(RATES.includes(rate) ? RATES : [...RATES, rate].sort((a, b) => a - b)).map((value) => (
          <option key={value} value={value}>
            {value}×
          </option>
        ))}
      </select>
    </label>
  );
}

function Markers(props: {
  sessionId: Id;
  markers: ReadonlyArray<Marker>;
  clock: SessionClock;
  onAdded: (marker: Marker) => void;
}) {
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const add = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const at = props.clock.time();
      const marker = await runSignedIn((api) =>
        api.sessions.addMarker({
          params: { sessionId: props.sessionId },
          payload: { at, label: label.trim() || "Marker" },
        }),
      );
      props.onAdded(marker);
      setLabel("");
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="viewer-markers" aria-labelledby="viewer-markers-heading">
      <h3 id="viewer-markers-heading" className="viewer-sr">
        Markers
      </h3>
      {props.markers.length > 0 && (
        <ul aria-label="Markers">
          {props.markers.map((marker) => (
            <li key={marker.markerId}>
              <button type="button" title="Jump to this marker" onClick={() => props.clock.seek(marker.at)}>
                {marker.label} ({formatTime(marker.at, false)})
              </button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={add}>
        <input
          type="text"
          value={label}
          maxLength={100}
          placeholder="Marker label (optional)"
          aria-label="Marker label"
          onChange={(event) => setLabel(event.target.value)}
        />
        <button type="submit" disabled={busy}>
          Add marker here
        </button>
      </form>
      {error && (
        <p className="viewer-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/**
 * A ready session: the player, the matches, the markers, the clipper and the clips.
 *
 * `session` can change while the page is open: when a video's link expires
 * the page fetches the session again and passes it here with fresh links.
 * Everything set on the page (In, Out, the title, the layout, the place on
 * the timeline) is this component's own state and stays.
 */
export function Viewer(props: {
  session: SessionDetail;
  deps: ViewerDeps;
  /** Whether the videos' links are being replaced, or could not be. */
  media: MediaState;
  /** Changes with every fresh set of links. */
  mediaEpoch: number;
  onVideoError: () => void;
  onRetryMedia: () => void;
}) {
  const { session, deps, media } = props;
  // Made once: the clock is the page's place on the timeline and outlives a change of links.
  const clock = useMemo(() => new SessionClock({ length: session.duration }), []);
  // Leaving the page stops the clock, which may be keeping time on a timer of its own.
  useEffect(() => () => clock.pause(), [clock]);

  const gameTracks = useMemo(
    () => session.tracks.filter((track) => track.kind === "game" && track.previewUrl !== undefined),
    [session],
  );
  const camTracks = useMemo(
    () => session.tracks.filter((track) => track.kind === "camera" && track.previewUrl !== undefined),
    [session],
  );
  const camById = useMemo(() => new Map<string, TrackView>(camTracks.map((t) => [t.trackId, t])), [camTracks]);
  // Anything with sound can go into a clip's mix: mics, and a game feed's
  // sound when it was recorded as a track of its own (neither has a preview).
  const audioTracks = useMemo(() => session.tracks.filter((track) => track.hasAudio), [session]);

  const [gameId, setGameId] = useState<string | undefined>(gameTracks[0]?.trackId);
  const game = gameTracks.find((track) => track.trackId === gameId) ?? gameTracks[0];
  const [includeGame, setIncludeGame] = useState(true);
  const [cams, setCams] = useState<CamState[]>(() =>
    initialCams(camTracks.map((t) => t.trackId), loadLayout(session.id)),
  );
  const [audioOff, setAudioOff] = useState<ReadonlySet<string>>(new Set());
  const [range, setRange] = useState<{ inPoint: number | null; outPoint: number | null }>({
    inPoint: null,
    outPoint: null,
  });
  const [title, setTitle] = useState("");
  const [markers, setMarkers] = useState<ReadonlyArray<Marker>>(() => [...session.markers].sort((a, b) => a.at - b.at));
  const [clips, setClips] = useState<ReadonlyArray<ClipSummary>>(() => newestFirst(session.clips));
  const [sending, setSending] = useState(false);
  const [formError, setFormError] = useState<string>();
  /** The clip requested from this page, whose progress is shown under the button. */
  const [requestedId, setRequestedId] = useState<string>();

  const { inPoint, outPoint } = range;
  const hasRange = inPoint !== null && outPoint !== null && outPoint > inPoint;

  // Remember the cameras' places for the next visit.
  useEffect(() => saveLayout(session.id, toSavedLayout(cams)), [session.id, cams]);

  const setIn = useCallback(() => {
    const time = clock.time();
    setRange((r) => ({ inPoint: time, outPoint: r.outPoint !== null && r.outPoint <= time ? null : r.outPoint }));
  }, [clock]);
  const setOut = useCallback(() => {
    const time = clock.time();
    setRange((r) => ({ inPoint: r.inPoint !== null && r.inPoint >= time ? null : r.inPoint, outPoint: time }));
  }, [clock]);

  const frameSeconds = 1 / (game?.fps && game.fps > 0 ? game.fps : 30);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : undefined;
      const action = keyAction({
        key: event.key,
        shiftKey: event.shiftKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        tag: target?.tagName,
        inputType: target instanceof HTMLInputElement ? target.type : undefined,
        editable: target?.isContentEditable === true,
      });
      if (!action) return;
      if (action.type === "setIn") setIn();
      else if (action.type === "setOut") setOut();
      else {
        // Space and the arrows would otherwise scroll the page.
        event.preventDefault();
        if (action.type === "toggle") clock.toggle();
        else if (action.type === "step") clock.step(action.seconds);
        else clock.step(action.frames * frameSeconds);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [clock, setIn, setOut, frameSeconds]);

  const replaceClip = useCallback((clip: ClipSummary) => {
    setClips((list) => list.map((old) => (old.id === clip.id ? clip : old)));
  }, []);

  // How many times each clip was changed from this page. A poll's answer that
  // was asked for before such a change describes the clip as it was, and
  // showing it would undo the change on screen (see the poll below).
  const edits = useRef(new Map<string, number>());
  const changeClip = useCallback(
    (clip: ClipSummary) => {
      edits.current.set(clip.id, (edits.current.get(clip.id) ?? 0) + 1);
      replaceClip(clip);
    },
    [replaceClip],
  );

  /** Clips the page stopped asking about: rendering for too long, or the asking kept failing. */
  const [stalled, setStalled] = useState<ReadonlySet<string>>(new Set());
  const [listNote, setListNote] = useState<string>();
  const dropClip = useCallback((clip: Pick<ClipSummary, "id" | "title">) => {
    setClips((list) => list.filter((old) => old.id !== clip.id));
    setRequestedId((id) => (id === clip.id ? undefined : id));
    setListNote(`"${clip.title}" was deleted, so it is no longer in the list.`);
  }, []);
  const checkAgain = useCallback((clipId: string) => {
    setFormError(undefined);
    // Out of `stalled`, the effect below starts asking again.
    setStalled((set) => new Set([...set].filter((id) => id !== clipId)));
  }, []);

  // Follow every clip that is still rendering, whether it was requested here
  // just now or was already under way when the page opened.
  //
  // One poll per clip, each with its own stop. An entry is removed only by
  // the poll that owns it: in development React mounts, unmounts and mounts
  // again, and the first mount's stopped polls finish after the second
  // mount's have started under the same clip ids.
  const polls = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const running = polls.current;
    return () => {
      for (const controller of running.values()) controller.abort();
      running.clear();
    };
  }, []);
  useEffect(() => {
    for (const clip of clips) {
      if (clip.status !== "rendering" || polls.current.has(clip.id) || stalled.has(clip.id)) continue;
      const clipId = clip.id;
      const controller = new AbortController();
      const { signal } = controller;
      polls.current.set(clipId, controller);
      const stall = () => setStalled((set) => new Set(set).add(clipId));
      pollClip({
        get: async () => {
          const before = edits.current.get(clipId) ?? 0;
          const answer = await runSignedIn((api) => api.clips.get({ params: { clipId } }));
          return (edits.current.get(clipId) ?? 0) === before ? answer : undefined;
        },
        intervalMs: deps.pollMs,
        ...(deps.pollLimitMs === undefined ? {} : { limitMs: deps.pollLimitMs }),
        signal,
        // Asking again cannot help once the sign-in has ended; the shell takes the user to sign in.
        fatal: isUnauthorized,
      })
        .then(
          (result) => {
            if (signal.aborted) return;
            if (result.kind === "finished") replaceClip(result.clip);
            else if (result.kind === "deleted") dropClip(clip);
            else if (result.kind === "timedOut") stall();
          },
          (failure) => {
            if (signal.aborted) return;
            stall();
            setFormError(`Could not check on "${clip.title}": ${errorMessage(failure)}`);
          },
        )
        .finally(() => {
          if (polls.current.get(clipId) === controller) polls.current.delete(clipId);
        });
    }
  }, [clips, stalled, deps.pollMs, deps.pollLimitMs, replaceClip, dropClip]);

  const layout = buildLayout({
    gameTrackId: includeGame && game ? game.trackId : undefined,
    cams: cams.flatMap((cam) => {
      const track = camById.get(cam.trackId);
      return track ? [{ trackId: track.trackId, on: cam.on, placement: cam.placement }] : [];
    }),
    audioTrackIds: audioTracks.filter((track) => !audioOff.has(track.trackId)).map((track) => track.trackId),
  });

  const makeClip = async () => {
    setFormError(undefined);
    const problem = validateClip({ inPoint, outPoint, layout });
    if (problem !== undefined || inPoint === null || outPoint === null) {
      setFormError(problem);
      return;
    }
    setSending(true);
    setRequestedId(undefined);
    try {
      const clip = await runSignedIn((api) =>
        api.clips.create({
          params: { sessionId: session.id },
          payload: buildRequest(title, inPoint, outPoint, layout),
        }),
      );
      setClips((list) => [clip, ...list.filter((old) => old.id !== clip.id)]);
      setRequestedId(clip.id);
    } catch (failure) {
      setFormError(errorMessage(failure));
    } finally {
      setSending(false);
    }
  };

  const requested = clips.find((clip) => clip.id === requestedId);
  const progress = sending
    ? "Sending the request…"
    : requested?.status === "rendering"
      ? "Rendering your clip… this can take a minute."
      : requested?.status === "ready"
        ? "Done! Your clip is in the list below."
        : undefined;

  const placeCam = (trackId: string, placement: Placement) =>
    setCams((list) => list.map((cam) => (cam.trackId === trackId ? { ...cam, placement } : cam)));
  // The camera being dragged comes to the front: last in this list, so drawn
  // on top in the clip. On the page only its stacking number changes (see Stage).
  const grabCam = (trackId: string) =>
    setCams((list) => [...list.filter((cam) => cam.trackId !== trackId), ...list.filter((cam) => cam.trackId === trackId)]);
  const toggleCam = (trackId: string, on: boolean) =>
    setCams((list) => list.map((cam) => (cam.trackId === trackId ? { ...cam, on } : cam)));
  const resetLayout = () => {
    forgetLayout(session.id);
    setCams(initialCams(camTracks.map((t) => t.trackId), parseSavedLayout(null)));
  };

  return (
    <div className="viewer">
      {game && gameTracks.length > 1 && (
        <label className="viewer-game-pick">
          Game view{" "}
          <select value={game.trackId} onChange={(event) => setGameId(event.target.value)}>
            {gameTracks.map((track) => (
              <option key={track.trackId} value={track.trackId}>
                {track.label}
              </option>
            ))}
          </select>
        </label>
      )}

      <Stage
        game={game}
        showGame={includeGame}
        tracks={camById}
        cams={cams}
        clock={clock}
        createPlayer={deps.createPlayer}
        epoch={props.mediaEpoch}
        onVideoError={props.onVideoError}
        onGrab={grabCam}
        onPlace={placeCam}
      />
      {!game && (
        <p className="viewer-muted viewer-small">
          This session has no game video to show. The cameras play on their own here, without sound, and can still be
          cut into clips.
        </p>
      )}
      {media.kind === "refreshing" && (
        <p className="viewer-notice viewer-muted" role="status">
          The video links expired. Getting fresh ones…
        </p>
      )}
      {media.kind === "failed" && (
        <p className="viewer-notice viewer-error" role="alert">
          <span>{media.message}</span>
          <button type="button" onClick={props.onRetryMedia}>
            Try again<span className="viewer-sr"> to load the video</span>
          </button>
        </p>
      )}

      <Timeline
        clock={clock}
        fallbackDuration={session.duration}
        inPoint={inPoint}
        outPoint={outPoint}
        markers={markers}
        matches={session.matches}
        onRange={setRange}
      />

      <Matches matches={session.matches} onJump={(time) => clock.seek(time)} />

      <Markers
        sessionId={session.id}
        markers={markers}
        clock={clock}
        onAdded={(marker) => setMarkers((list) => [...list, marker].sort((a, b) => a.at - b.at))}
      />

      <section className="viewer-card" aria-label="Make a clip">
        <div className="viewer-inout">
          <div>
            <button type="button" className="primary" title="Shortcut: I" onClick={setIn}>
              Set In
            </button>
            <button
              type="button"
              className="viewer-point"
              aria-label={`In point: ${inPoint === null ? "not set" : formatTime(inPoint)}. Jump to it.`}
              disabled={inPoint === null}
              onClick={() => inPoint !== null && clock.seek(inPoint)}
            >
              {formatTime(inPoint)}
            </button>
          </div>
          <div>
            <button type="button" className="primary" title="Shortcut: O" onClick={setOut}>
              Set Out
            </button>
            <button
              type="button"
              className="viewer-point"
              aria-label={`Out point: ${outPoint === null ? "not set" : formatTime(outPoint)}. Jump to it.`}
              disabled={outPoint === null}
              onClick={() => outPoint !== null && clock.seek(outPoint)}
            >
              {formatTime(outPoint)}
            </button>
          </div>
          <div className="viewer-muted">
            Length: <span data-testid="clip-length">{hasRange ? formatTime(outPoint - inPoint) : "--"}</span>
          </div>
          <TimeReadout clock={clock} fallbackDuration={session.duration} />
        </div>

        <div className="viewer-nudge" role="group" aria-label="Playback">
          <button type="button" aria-label="Back 5 seconds" onClick={() => clock.step(-5)}>
            −5s
          </button>
          <button type="button" aria-label="Back 1 second" title="Shortcut: left arrow" onClick={() => clock.step(-1)}>
            −1s
          </button>
          <button type="button" aria-label="Back 1 frame" title="Shortcut: ," onClick={() => clock.step(-frameSeconds)}>
            −1 frame
          </button>
          <PlayButton clock={clock} />
          <button type="button" aria-label="Forward 1 frame" title="Shortcut: ." onClick={() => clock.step(frameSeconds)}>
            +1 frame
          </button>
          <button type="button" aria-label="Forward 1 second" title="Shortcut: right arrow" onClick={() => clock.step(1)}>
            +1s
          </button>
          <button type="button" aria-label="Forward 5 seconds" onClick={() => clock.step(5)}>
            +5s
          </button>
          <button
            type="button"
            disabled={!hasRange}
            onClick={() => inPoint !== null && outPoint !== null && clock.playRange(inPoint, outPoint)}
          >
            ▶ Play In→Out
          </button>
          <RateSelect clock={clock} />
        </div>

        <fieldset className="viewer-sources">
          <legend>Include in clip</legend>
          {game && (
            <label>
              <input type="checkbox" checked={includeGame} onChange={(event) => setIncludeGame(event.target.checked)} />{" "}
              Game video
            </label>
          )}
          {camTracks.map((track) => (
            <label key={track.trackId}>
              <input
                type="checkbox"
                checked={cams.find((cam) => cam.trackId === track.trackId)?.on ?? false}
                onChange={(event) => toggleCam(track.trackId, event.target.checked)}
              />{" "}
              {track.label}
              {/cam/i.test(track.label) ? "" : " cam"}
            </label>
          ))}
          {audioTracks.map((track) => (
            <label key={track.trackId}>
              <input
                type="checkbox"
                checked={!audioOff.has(track.trackId)}
                onChange={(event) =>
                  setAudioOff((off) => {
                    const next = new Set(off);
                    if (event.target.checked) next.delete(track.trackId);
                    else next.add(track.trackId);
                    return next;
                  })
                }
              />{" "}
              {track.label}
              {/audio|mic/i.test(track.label) ? "" : track.kind === "mic" ? " mic" : " audio"}
            </label>
          ))}
        </fieldset>
        {camTracks.length > 0 && (
          <p className="viewer-muted viewer-small">
            Drag a camera to move it, drag its corner to resize. The clip uses exactly this layout.{" "}
            <button type="button" className="viewer-link" onClick={resetLayout}>
              Reset layout
            </button>
          </p>
        )}
        <p className="viewer-muted viewer-small">
          The preview always plays all audio mixed together; the clip uses only what is ticked.
        </p>

        <div className="viewer-make">
          <input
            type="text"
            value={title}
            maxLength={100}
            placeholder="Clip title (optional)"
            aria-label="Clip title"
            onChange={(event) => setTitle(event.target.value)}
          />
          <button type="button" className="primary viewer-big" disabled={!hasRange || sending} onClick={makeClip}>
            Make clip
          </button>
        </div>
        <div className="viewer-job" role="status">
          {progress && (
            <>
              {requested?.status !== "ready" && <div className="viewer-progress" aria-hidden="true" />}
              <span>{progress}</span>
            </>
          )}
        </div>
        {requested?.status === "failed" && (
          <p className="viewer-error" role="alert">
            The clip failed: {requested.failure ?? "no reason was given"}
          </p>
        )}
        {formError && (
          <p className="viewer-error" role="alert">
            {formError}
          </p>
        )}
      </section>

      <ClipList
        clips={clips}
        newId={requestedId}
        stalled={stalled}
        note={listNote}
        onCheckAgain={checkAgain}
        onJump={(time) => clock.seek(time)}
        onChanged={changeClip}
        onDeleted={dropClip}
      />
    </div>
  );
}
