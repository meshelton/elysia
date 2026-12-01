import { useEffect, useState } from "react";
import { run } from "../../api.ts";
import { paths } from "../../routes.ts";
import { type ClipView, clipView, isClipId, isNotFound, POLL_MS, shouldPoll, titleFor } from "./clipView.ts";
import "./share.css";

/**
 * Follows one public clip: asks the API, and keeps asking every few seconds
 * while the clip is still rendering. `retry` asks again after a failed request.
 */
function useSharedClip(clipId: string): { view: ClipView; retry: () => void } {
  const [view, setView] = useState<ClipView>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!isClipId(clipId)) {
      setView({ kind: "notFound" });
      return;
    }
    // Set when the page moves to another clip or closes, so a late answer is dropped.
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let latest: ClipView = { kind: "loading" };

    const show = (next: ClipView) => {
      latest = next;
      setView(next);
      if (shouldPoll(next)) timer = setTimeout(check, POLL_MS);
    };

    const check = async () => {
      try {
        const clip = await run((api) => api.public.clip({ params: { clipId } }));
        if (!stopped) show(clipView(clip));
      } catch (error) {
        if (stopped) return;
        if (isNotFound(error)) show({ kind: "notFound" });
        // One failed check while rendering is not news: keep waiting and ask again.
        else if (shouldPoll(latest)) show(latest);
        else show({ kind: "unreachable" });
      }
    };

    setView(latest);
    void check();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [clipId, attempt]);

  return { view, retry: () => setAttempt((n) => n + 1) };
}

/** The public page behind a clip's share link. Works without signing in. */
export function SharedClipPage({ clipId }: { clipId: string }) {
  const { view, retry } = useSharedClip(clipId);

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
      <Body view={view} retry={retry} />
      <p className="share-home">
        <a href={paths.sessions}>Smash Clips</a>
      </p>
    </main>
  );
}

function Body({ view, retry }: { view: ClipView; retry: () => void }) {
  switch (view.kind) {
    case "loading":
      return (
        <p className="share-note" role="status">
          Loading…
        </p>
      );
    case "ready":
      return (
        <>
          <h1>{view.title}</h1>
          {/* No caption track exists for clips, so there is none to offer. */}
          <video className="share-video" src={view.url} controls playsInline preload="metadata" aria-label={view.title} />
          <p>
            <a className="share-download" href={view.downloadUrl} download>
              Download
            </a>
          </p>
        </>
      );
    case "rendering":
      return (
        <>
          <h1>{view.title}</h1>
          <p className="share-note" role="status">
            This clip is still rendering. It will appear here when it is ready.
          </p>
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
