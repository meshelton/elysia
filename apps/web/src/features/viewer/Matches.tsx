import type { Match } from "@smash-clips/core";
import { matchLines } from "./matches.ts";

/** The session's matches, each a button that jumps to where it starts. Shows nothing for a session without any. */
export function Matches(props: { matches: ReadonlyArray<Match>; onJump: (time: number) => void }) {
  if (props.matches.length === 0) return null;
  return (
    <section className="viewer-matches" aria-labelledby="viewer-matches-heading">
      <h3 id="viewer-matches-heading">Matches</h3>
      <ol aria-label="Matches">
        {matchLines(props.matches).map((line) => (
          <li key={line.id}>
            <button type="button" title="Jump to the start of this match" onClick={() => props.onJump(line.startedAt)}>
              {line.name}
              {line.mode ? ` · ${line.mode}` : ""} · {line.start} · {line.length}
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
