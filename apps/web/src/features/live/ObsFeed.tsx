import { useId, useState } from "react";
import { run } from "../../api.ts";
import { apiErrorMessage } from "./errors.ts";
import { DEFAULT_GAME_LABEL, gameLabel } from "./publish.ts";

/**
 * The name of the hidden frame companion links are opened in.
 *
 * A `smashclips://` link is not a page: the browser hands it to the desktop
 * companion and stays where it is. Opened in the page's own window, though,
 * a browser may still announce that the page is being left, and LiveKit's
 * client leaves the room when it hears that. So the link is opened in a
 * frame nobody sees, `CompanionFrame`.
 */
export const COMPANION_FRAME = "live-companion-frame";

/**
 * The hidden frame itself. It is on the page for as long as the room is, so
 * a link that comes back from the server late still has its frame to open in.
 */
export function CompanionFrame() {
  return <iframe name={COMPANION_FRAME} title="Companion link" hidden />;
}

/** Hand a `smashclips://` link to the desktop companion, without leaving the page. */
export const openCompanionLink = (link: string): void => {
  // A window name that is a frame on the page opens the link in that frame.
  window.open(link, COMPANION_FRAME);
};

interface Sent {
  readonly link: string;
  readonly label: string;
  readonly minutes: number;
}

/**
 * "Go live with OBS": ask the server for a one-time link and open it, which
 * starts the desktop companion. The companion sets OBS up and starts it
 * streaming; the feed then shows up in the room by itself, as a game feed
 * of ours.
 */
export function ObsFeed(props: { openLink: (link: string) => void }) {
  const [label, setLabel] = useState(DEFAULT_GAME_LABEL);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<Sent>();
  const [problem, setProblem] = useState<string>();
  const labelInput = useId();

  const goLive = async () => {
    setBusy(true);
    setProblem(undefined);
    setSent(undefined);
    const tidy = gameLabel(label);
    try {
      const answer = await run((api) => api.live.obsFeed({ payload: { label: tidy } }));
      setSent({ link: answer.link, label: tidy, minutes: Math.max(1, Math.round(answer.expiresInSeconds / 60)) });
      props.openLink(answer.link);
    } catch (error) {
      setProblem(`The feed could not be set up. ${apiErrorMessage(error)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <form
        className="live-fields"
        onSubmit={(event) => {
          event.preventDefault();
          void goLive();
        }}
      >
        <label htmlFor={labelInput}>Label</label>
        <input
          id={labelInput}
          type="text"
          value={label}
          maxLength={40}
          autoComplete="off"
          onChange={(event) => setLabel(event.target.value)}
        />
        <button type="submit" className="primary" disabled={busy}>
          Open OBS
        </button>
      </form>
      <p className="live-muted live-small">
        For PC games: the Smash Clips companion app starts OBS on this computer and sends the game here at full
        quality, with only that game's sound.
      </p>
      {/* Always there, so screen readers announce what is put in it. */}
      <div role="status" className="live-small">
        {sent && (
          <>
            <p>
              Opening the companion app. It starts OBS, and “{sent.label}” appears under “Watch” once OBS is
              streaming.
            </p>
            <p className="live-muted">
              Nothing happened?{" "}
              <a href={sent.link} target={COMPANION_FRAME}>
                Open the companion again
              </a>
              . If that does nothing either, the companion app is not installed on this computer: install it, then
              press “Open OBS” once more. The link works once, for the next {sent.minutes} minutes.
            </p>
          </>
        )}
      </div>
      {problem && (
        <p role="alert" className="live-error">
          {problem}
        </p>
      )}
    </>
  );
}
