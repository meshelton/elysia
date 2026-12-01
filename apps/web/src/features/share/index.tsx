import { type MouseEvent, type SyntheticEvent, useEffect, useRef, useState } from "react";
import { run } from "../../api.ts";
import { linkIsStale } from "../../app/mediaLinks.ts";
import { paths } from "../../routes.ts";
import {
  afterWaiting,
  type ClipView,
  clipView,
  isClipId,
  isNotFound,
  isRefusal,
  POLL_MS,
  shouldPoll,
  titleFor,
} from "./clipView.ts";
import "./share.css";

interface SharedClip {
  view: ClipView;
  /** Start over: the loading message, then whatever the API answers. */
  retry: () => void;
  /**
   * Ask again without leaving what is on screen, for links that work (they
   * expire an hour after the API made them). Resolves with the new view.
   */
  refresh: () => Promise<ClipView>;
  /** When the links on screen arrived, in milliseconds. */
  receivedAt: () => number;
}

/**
 * Follows one clip: asks the API, and keeps asking every few seconds while
 * the clip is still rendering.
 *
 * The public endpoint answers only for clips whose link was made public. For
 * any other clip it says "not found", and then the members' endpoint is
 * tried: a signed-in member may open every clip's share page. Everyone else
 * gets the same "not available" whatever the reason.
 */
function useSharedClip(clipId: string): SharedClip {
  const [view, setView] = useState<ClipView>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const refresh = useRef<() => Promise<ClipView>>(async () => ({ kind: "loading" }));
  const receivedAt = useRef(0);

  useEffect(() => {
    if (!isClipId(clipId)) {
      setView({ kind: "notFound" });
      return;
    }
    // Set when the page moves to another clip or closes, so a late answer is dropped.
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let latest: ClipView = { kind: "loading" };
    // Which endpoint showed the clip. Once it was the members' one, the public one is not asked again.
    let asMember = false;
    /** When the clip was first seen rendering, to give up after a while. */
    let renderingSince: number | undefined;

    const fetchView = async (): Promise<ClipView> => {
      if (!asMember) {
        try {
          return clipView(await run((api) => api.public.clip({ params: { clipId } })));
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      }
      try {
        const clip = await run((api) => api.clips.get({ params: { clipId } }));
        asMember = true;
        return clipView(clip);
      } catch (error) {
        if (isRefusal(error)) return { kind: "notFound" };
        throw error;
      }
    };

    const show = (next: ClipView) => {
      clearTimeout(timer);
      if (next.kind === "rendering") renderingSince ??= Date.now();
      const shown = afterWaiting(next, renderingSince === undefined ? 0 : Date.now() - renderingSince);
      latest = shown;
      if (shown.kind === "ready") receivedAt.current = Date.now();
      setView(shown);
      if (shouldPoll(shown)) timer = setTimeout(() => void check(), POLL_MS);
    };

    const check = async (): Promise<ClipView> => {
      try {
        const next = await fetchView();
        if (!stopped) show(next);
      } catch {
        if (stopped) return latest;
        // One failed check while rendering is not news: keep waiting and ask again.
        if (shouldPoll(latest)) show(latest);
        else show({ kind: "unreachable" });
      }
      return latest;
    };

    refresh.current = check;
    setView(latest);
    void check();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [clipId, attempt]);

  return {
    view,
    retry: () => setAttempt((n) => n + 1),
    refresh: () => refresh.current(),
    receivedAt: () => receivedAt.current,
  };
}

/** The page behind a clip's share link. Works without signing in when the clip's link is public. */
export function SharedClipPage({ clipId }: { clipId: string }) {
  const clip = useSharedClip(clipId);
  const { view } = clip;

  // The tab carries the clip's name while this page is open, and gets its old name back after.
  const title = titleFor(view);
  useEffect(() => {
    if (title === undefined) return;
    const before = document.title;
    document.title = title;
    return () => {
      document.title = before;
    };
  }, [title]);

  return (
    <main className="share">
      <Body clip={clip} />
      <p className="share-home">
        <a href={paths.sessions}>Smash Clips</a>
      </p>
    </main>
  );
}

/** A ready clip: the player and the download link, both kept working when their links expire. */
function ReadyClip({ view, clip }: { view: Extract<ClipView, { kind: "ready" }>; clip: SharedClip }) {
  /** The video failed even with a fresh link. */
  const [failed, setFailed] = useState(false);
  /** Bumped to load the video anew, also when the fresh link happens to be the same text. */
  const [reloads, setReloads] = useState(0);
  const retried = useRef(false);
  /** Where the video was when it failed, to carry on from there. */
  const resumeAt = useRef<number>(undefined);
  const download = useRef<HTMLAnchorElement>(null);
  const skipCheck = useRef(false);

  // The video stopped loading, most likely because its link expired while the
  // page sat open. Once, quietly, get a fresh link and carry on at the same
  // time; if the fresh one fails too, say so.
  const onError = async (event: SyntheticEvent<HTMLVideoElement>) => {
    if (retried.current) {
      setFailed(true);
      return;
    }
    retried.current = true;
    const at = event.currentTarget.currentTime;
    resumeAt.current = Number.isFinite(at) && at > 0 ? at : undefined;
    const next = await clip.refresh();
    // Any other answer (deleted, unreachable) replaces this whole view.
    if (next.kind === "ready") setReloads((n) => n + 1);
  };

  const tryAgain = async () => {
    retried.current = false;
    const next = await clip.refresh();
    if (next.kind !== "ready") return;
    setFailed(false);
    setReloads((n) => n + 1);
  };

  // A download through an expired link saves an error page (or nothing). So
  // an old link is replaced first, and the click is repeated on the new one.
  const onDownload = async (event: MouseEvent<HTMLAnchorElement>) => {
    if (skipCheck.current) {
      skipCheck.current = false;
      return;
    }
    if (!linkIsStale(clip.receivedAt(), Date.now())) return;
    event.preventDefault();
    const next = await clip.refresh();
    const link = download.current;
    if (next.kind !== "ready" || !link) return;
    // React sets the same address on its next render; set here so the click below already uses it.
    link.href = next.downloadUrl;
    skipCheck.current = true;
    link.click();
  };

  return (
    <>
      <h1>{view.title}</h1>
      {failed ? (
        <div role="alert">
          <p className="share-note share-bad">This clip could not be played.</p>
          <button type="button" onClick={() => void tryAgain()}>
            Try again
          </button>
        </div>
      ) : (
        // No caption track exists for clips, so there is none to offer.
        <video
          key={reloads}
          className="share-video"
          src={view.url}
          controls
          playsInline
          preload="metadata"
          aria-label={view.title}
          onError={(event) => void onError(event)}
          onLoadedMetadata={(event) => {
            const at = resumeAt.current;
            resumeAt.current = undefined;
            if (at === undefined) return;
            const video = event.currentTarget;
            video.currentTime = at;
            // It was being watched when it failed; the browser may still refuse to start it unasked.
            void Promise.resolve(video.play()).catch(() => {});
          }}
          // It loaded: a failure from here on is a new one (an hour later, say) and earns its own fresh link.
          onLoadedData={() => {
            retried.current = false;
          }}
        />
      )}
      <p>
        <a
          ref={download}
          className="share-download"
          href={view.downloadUrl}
          download
          onClick={(event) => void onDownload(event)}
        >
          Download
        </a>
      </p>
    </>
  );
}

function Body({ clip }: { clip: SharedClip }) {
  const { view, retry } = clip;
  switch (view.kind) {
    case "loading":
      return (
        <p className="share-note" role="status">
          Loading…
        </p>
      );
    case "ready":
      return <ReadyClip view={view} clip={clip} />;
    case "rendering":
      return (
        <>
          <h1>{view.title}</h1>
          <p className="share-note" role="status">
            This clip is still rendering. It will appear here when it is ready.
          </p>
        </>
      );
    case "slow":
      return (
        <>
          <h1>{view.title}</h1>
          <p className="share-note" role="status">
            This clip is taking unusually long to render. It may be stuck.
          </p>
          <button type="button" onClick={retry}>
            Check again
          </button>
        </>
      );
    case "failed":
      return (
        <>
          <h1>{view.title}</h1>
          <p className="share-note share-bad" role="alert">
            This clip failed to render.
          </p>
        </>
      );
    case "notFound":
      return (
        <>
          <h1>Clip not available</h1>
          <p className="share-note">This link does not lead to a clip you can watch.</p>
        </>
      );
    case "unreachable":
      return (
        <>
          <h1>Could not load the clip</h1>
          <p className="share-note share-bad" role="alert">
            The site could not be reached.
          </p>
          <button type="button" onClick={retry}>
            Try again
          </button>
        </>
      );
  }
}
