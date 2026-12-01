import type { ClipSummary } from "@smash-clips/core";
import { useState } from "react";
import { run } from "../../api.ts";
import { paths } from "../../routes.ts";
import { describeStatus, shareUrl } from "./clip.ts";
import { errorMessage } from "./errors.ts";
import { formatTime } from "./time.ts";

function ClipRow(props: {
  clip: ClipSummary;
  isNew: boolean;
  onJump: (time: number) => void;
  onChanged: (clip: ClipSummary) => void;
}) {
  const { clip } = props;
  const [playing, setPlaying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const watchable = clip.status === "ready" && clip.url !== undefined;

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
        await run((api) => api.clips.setVisibility({ params: { clipId: clip.id }, payload: { public: isPublic } })),
      );
    } catch (failure) {
      setError(errorMessage(failure));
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
              <button type="button" aria-expanded={playing} onClick={() => setPlaying(!playing)}>
                {playing ? "Close" : "Play"}
                <span className="viewer-sr"> {clip.title}</span>
              </button>
              <a href={clip.downloadUrl ?? clip.url} download>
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
          <label title="When off, only signed-in members can open the share link.">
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
      {error && (
        <p className="viewer-error" role="alert">
          {error}
        </p>
      )}
      {watchable && playing && (
        <video className="viewer-clip-video" src={clip.url} controls autoPlay playsInline aria-label={`Clip: ${clip.title}`} />
      )}
    </li>
  );
}

/** The session's clips, newest first. */
export function ClipList(props: {
  clips: ReadonlyArray<ClipSummary>;
  /** The clip just made here, outlined so it is easy to find. */
  newId: string | undefined;
  onJump: (time: number) => void;
  onChanged: (clip: ClipSummary) => void;
}) {
  return (
    <section aria-labelledby="viewer-clips-heading">
      <h3 id="viewer-clips-heading">Clips from this session</h3>
      {props.clips.length === 0 ? (
        <p className="viewer-muted">No clips yet.</p>
      ) : (
        <ul className="viewer-clip-list">
          {props.clips.map((clip) => (
            <ClipRow
              key={clip.id}
              clip={clip}
              isNew={clip.id === props.newId}
              onJump={props.onJump}
              onChanged={props.onChanged}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
