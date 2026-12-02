/** The session's matches (one game each), as the viewer lists them and marks them on the timeline. */
import type { Match } from "@smash-clips/core";
import { formatTime, percentOf } from "./time.ts";

export interface MatchLine {
  readonly id: string;
  /** `Match 1`, `Match 2`, … in start order. */
  readonly name: string;
  /** Where it starts on the session's timeline, in seconds. */
  readonly startedAt: number;
  /** The same, as text. */
  readonly start: string;
  /** How long it ran, or "in progress" for a match that has no end yet. */
  readonly length: string;
  /** The game mode, when one was recorded. */
  readonly mode: string | undefined;
}

/** What to say about each match. `matches` are in start order, as the API sends them. */
export const matchLines = (matches: ReadonlyArray<Match>): MatchLine[] =>
  matches.map((match, index) => ({
    id: match.id,
    name: `Match ${index + 1}`,
    startedAt: match.startedAt,
    start: formatTime(match.startedAt, false),
    length: match.endedAt === undefined ? "in progress" : formatTime(Math.max(0, match.endedAt - match.startedAt), false),
    mode: match.mode,
  }));

/**
 * Where a match sits on the timeline, in percent of its width. A match with
 * no end yet runs to the end of the recording.
 */
export const matchSpan = (match: Pick<Match, "startedAt" | "endedAt">, total: number): { left: number; width: number } => {
  const left = percentOf(match.startedAt, total);
  const right = percentOf(match.endedAt ?? total, total);
  return { left, width: Math.max(0, right - left) };
};

/** An ended match as a list of watchable cuts shows it. */
export interface CutLine {
  readonly id: string;
  /** `Match 1`, `Match 2`, … counted over all the session's matches, as `matchLines` does. */
  readonly name: string;
  readonly start: string;
  readonly length: string;
  /** The link to the match's own file, once it has been cut (`Match.cut`). */
  readonly url: string | undefined;
}

/**
 * The session's ended matches, each with its cut when there is one: what the
 * room page and a session that is not ready yet offer to play. Empty when no
 * match has a cut yet (nothing to offer; with LiveKit there never is one).
 */
export const cutLines = (matches: ReadonlyArray<Match>): CutLine[] => {
  const lines = matchLines(matches).flatMap((line, index) => {
    const match = matches[index]!;
    return match.endedAt === undefined ? [] : [{ id: line.id, name: line.name, start: line.start, length: line.length, url: match.cut?.url }];
  });
  return lines.some((line) => line.url !== undefined) ? lines : [];
};
