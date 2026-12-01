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
