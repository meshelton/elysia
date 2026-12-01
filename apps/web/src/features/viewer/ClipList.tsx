import type { ClipSummary } from "@smash-clips/core";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { linkIsStale } from "../../app/mediaLinks.ts";
import { runSignedIn } from "../../app/signedIn.ts";
import { paths } from "../../routes.ts";
import { describeStatus, shareUrl } from "./clip.ts";
import { errorMessage, isNotFound } from "./errors.ts";
import { formatTime } from "./time.ts";

function ClipRow(props: {
  clip: ClipSummary;
  isNew: boolean;
  /** Rendering for so long that the page stopped asking about it. */
  stalled: boolean;
  onCheckAgain: (clipId: string) => void;
  onJump: (time: number) => void;
  onChanged: (clip: ClipSummary) => void;
  /** The API says this clip no longer exists. */
  onDeleted: (clip: ClipSummary) => void;
}) {
  const { clip } = props;
  const [playing, setPlaying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  /** Fetching fresh links before a play or a download. */
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>();
  /** The clip's video failed even with a fresh link. */
  const [playFailed, setPlayFailed] = useState(false);
  /** Bumped to load the video anew, also when the fresh link happens to be the same text. */
  const [reloads, setReloads] = useState(0);
  const retried = useRef(false);
  const download = useRef<HTMLAnchorElement>(null);
  const watchable = clip.status === "ready" && clip.url !== undefined;

  // Links expire an hour after the API made them; this is when this row's arrived.
  const receivedAt = useRef(Date.now());
  useEffect(() => {
    receivedAt.current = Date.now();
  }, [clip.url, clip.downloadUrl]);

  /** Ask for the clip again, for links that work. Resolves with it, or undefined when that failed (and says why). */
  const refresh = async (): Promise<ClipSummary | undefined> => {
    setRefreshing(true);
    setError(undefined);
    try {
      const fresh = await runSignedIn((api) => api.clips.get({ params: { clipId: clip.id } }));
      receivedAt.current = Date.now();
      props.onChanged(fresh);
      return fresh;
    } catch (failure) {
      if (isNotFound(failure)) props.onDeleted(clip);
      else setError(`Could not get a fresh link for this clip. ${errorMessage(failure)}`);
      return undefined;
    } finally {
      setRefreshing(false);
    }
  };

  const togglePlay = async () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (linkIsStale(receivedAt.current, Date.now()) && !(await refresh())) return;
    retried.current = false;
    setPlayFailed(false);
    setPlaying(true);
  };

  // The video stopped loading. Once, quietly, try a fresh link (the old one
  // may have expired while the clip sat open); if that fails too, say so.
  const onVideoError = async () => {
    if (retried.current) {
      setPlayFailed(true);
      return;
    }
    retried.current = true;
    if (await refresh()) setReloads((n) => n + 1);
    else setPlayFailed(true);
  };

  const retryPlay = async () => {
    retried.current = false;
    setPlayFailed(false);
    if (await refresh()) setReloads((n) => n + 1);
    else setPlayFailed(true);
  };

  // A download through an expired link saves an error page (or nothing). So
  // an old link is replaced first, and the click is repeated on the new one.
  const skipCheck = useRef(false);
  const onDownload = async (event: MouseEvent<HTMLAnchorElement>) => {
    if (skipCheck.current) {
      skipCheck.current = false;
      return;
    }
    if (!linkIsStale(receivedAt.current, Date.now())) return;
    event.preventDefault();
    const fresh = await refresh();
    const link = download.current;
    const href = fresh?.downloadUrl ?? fresh?.url;
    if (!link || href === undefined) return;
    // React sets the same address on its next render; set here so the click below already uses it.
    link.href = href;
    skipCheck.current = true;
    link.click();
  };

  const copy = async () => {
    const url = shareUrl(paths.sharedClip(clip.id), window.location.origin);
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // No clipboard access (an insecure page, a refused permission): show the link to copy by hand.
      window.prompt("Copy this link:", url);
    }
  };

  const setPublic = async (isPublic: boolean) => {
    setSaving(true);
    setError(undefined);
    try {
      // Show what the server answered, not what was asked for.
      props.onChanged(
        await runSignedIn((api) => api.clips.setVisibility({ params: { clipId: clip.id }, payload: { public: isPublic } })),
      );
    } catch (failure) {
      if (isNotFound(failure)) props.onDeleted(clip);
      else setError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <li className={props.isNew ? "new" : undefined} aria-label={clip.title}>
      <div className="viewer-clip-head">
        <div>
          <strong>{clip.title}</strong>
          <div className="viewer-muted viewer-small">
            {formatTime(clip.start)} → {formatTime(clip.end)} ({formatTime(clip.end - clip.start)}) ·{" "}
            <span className={`viewer-status-${clip.status}`}>{describeStatus(clip)}</span>
          </div>
        </div>
        <div className="viewer-clip-actions">
          {watchable && (
            <>
              <button type="button" aria-expanded={playing} disabled={refreshing} onClick={() => void togglePlay()}>
                {playing ? "Close" : "Play"}
                <span className="viewer-sr"> {clip.title}</span>
              </button>
              <a ref={download} href={clip.downloadUrl ?? clip.url} download onClick={(event) => void onDownload(event)}>
                Download<span className="viewer-sr"> {clip.title}</span>
              </a>
            </>
          )}
          <a href={paths.sharedClip(clip.id)} target="_blank" rel="noopener">
            Share page<span className="viewer-sr"> for {clip.title}</span>
          </a>
          <button type="button" onClick={copy}>
            {copied ? "Copied!" : "Copy link"}
            <span className="viewer-sr"> to {clip.title}</span>
          </button>
          <label title="When off, the share link still opens for signed-in members, and for nobody else.">
            <input
              type="checkbox"
              checked={clip.public}
              disabled={saving}
              onChange={(event) => void setPublic(event.target.checked)}
            />{" "}
            Link works without signing in<span className="viewer-sr"> for {clip.title}</span>
          </label>
          <button type="button" onClick={() => props.onJump(clip.start)}>
            Jump here<span className="viewer-sr">: {clip.title}</span>
          </button>
        </div>
      </div>
      {props.stalled && clip.status === "rendering" && (
        <p className="viewer-notice" role="status">
          <span>This clip is taking unusually long to render. It may be stuck.</span>
          <button type="button" onClick={() => props.onCheckAgain(clip.id)}>
            Check again<span className="viewer-sr"> on {clip.title}</span>
          </button>
        </p>
      )}
      {error && (
        <p className="viewer-error" role="alert">
          {error}
        </p>
      )}
      {watchable && playing && !playFailed && (
        <video
          key={reloads}
          className="viewer-clip-video"
          src={clip.url}
          controls
          autoPlay
          playsInline
          aria-label={`Clip: ${clip.title}`}
          onError={() => void onVideoError()}
          // It loaded: a failure from here on is a new one (an hour later, say) and earns its own fresh link.
          onLoadedData={() => {
            retried.current = false;
          }}
        />
      )}
      {watchable && playing && playFailed && (
        <p className="viewer-notice viewer-error" role="alert">
          <span>This clip could not be played.</span>
          <button type="button" disabled={refreshing} onClick={() => void retryPlay()}>
            Try again<span className="viewer-sr"> to play {clip.title}</span>
          </button>
        </p>
      )}
    </li>
  );
}

/** The session's clips, newest first. */
export function ClipList(props: {
  clips: ReadonlyArray<ClipSummary>;
  /** The clip just made here, outlined so it is easy to find. */
  newId: string | undefined;
  /** Clips that have been rendering for so long that the page stopped asking about them. */
  stalled: ReadonlySet<string>;
  /** Something that happened to the list itself (a clip turned out to be deleted). */
  note: string | undefined;
  onCheckAgain: (clipId: string) => void;
  onJump: (time: number) => void;
  onChanged: (clip: ClipSummary) => void;
  onDeleted: (clip: ClipSummary) => void;
}) {
  return (
    <section aria-labelledby="viewer-clips-heading">
      <h3 id="viewer-clips-heading">Clips from this session</h3>
      {/* Always in the page, so a screen reader announces the note when it appears. */}
      <p className="viewer-muted viewer-list-note" role="status">
        {props.note}
      </p>
      {props.clips.length === 0 ? (
        <p className="viewer-muted">No clips yet.</p>
      ) : (
        <ul className="viewer-clip-list">
          {props.clips.map((clip) => (
            <ClipRow
              key={clip.id}
              clip={clip}
              isNew={clip.id === props.newId}
              stalled={props.stalled.has(clip.id)}
              onCheckAgain={props.onCheckAgain}
              onJump={props.onJump}
              onChanged={props.onChanged}
              onDeleted={props.onDeleted}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
