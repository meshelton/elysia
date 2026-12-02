import type { Match } from "@smash-clips/core";
import { useId, useState } from "react";
import { cutLines } from "./matches.ts";
import "./MatchCuts.css";

/**
 * The night's ended matches, each cut into a file of its own while the night
 * went on: a button plays one under the list. Shown on the room page and on a
 * session that is not ready to watch yet. Shows nothing until a match has a
 * cut.
 *
 * The link a match was played from is kept while it plays: the page fetches
 * the session again every few seconds, with new links, and a new one would
 * start the video over.
 */
export function MatchCuts(props: { matches: ReadonlyArray<Match>; heading: string; note?: string }) {
  const lines = cutLines(props.matches);
  const [playing, setPlaying] = useState<{ readonly id: string; readonly url: string }>();
  const headingId = useId();
  const playerId = useId();
  if (lines.length === 0) return null;
  const shown = lines.find((line) => line.id === playing?.id);
  return (
    <section className="match-cuts" aria-labelledby={headingId}>
      <h3 id={headingId}>{props.heading}</h3>
      {props.note && <p className="match-cuts-note">{props.note}</p>}
      <ol aria-labelledby={headingId}>
        {lines.map((line) => (
          <li key={line.id}>
            <span>
              {line.name} · {line.start} · {line.length}
            </span>{" "}
            {line.url === undefined ? (
              <span className="match-cuts-muted">being cut…</span>
            ) : (
              <button
                type="button"
                aria-label={playing?.id === line.id ? `Close ${line.name}` : `Play ${line.name}`}
                aria-expanded={playing?.id === line.id}
                aria-controls={playerId}
                onClick={() => setPlaying(playing?.id === line.id ? undefined : { id: line.id, url: line.url! })}
              >
                {playing?.id === line.id ? "Close" : "Play"}
              </button>
            )}
          </li>
        ))}
      </ol>
      <div id={playerId}>
        {shown && playing && (
          <video className="match-cuts-video" src={playing.url} controls autoPlay playsInline aria-label={`${shown.name}, cut during the night`} />
        )}
      </div>
    </section>
  );
}
