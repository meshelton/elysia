/** Suggested clips: what to call them, how to show them, and whether one was already made. */
import type { ClipSummary, HighlightSuggestion } from "@smash-clips/core";
import { formatTime } from "./time.ts";

/** A clip this close to a suggestion's start and end, in seconds, is that suggestion's clip. */
export const SAME_RANGE_SECONDS = 0.1;

// A little slack on top: 12.3 - 12.2 is not exactly 0.1 in floating point.
const near = (a: number, b: number): boolean => Math.abs(a - b) <= SAME_RANGE_SECONDS + 1e-9;

/**
 * The clip already made from a suggestion, if any. Decided from the session's
 * clips alone (same start and end), so it holds after a reload and for a clip
 * someone else made. A failed clip does not count: the suggestion is offered
 * again, which is how to retry it. `clips` are newest first, so the newest wins.
 */
export const clipForSuggestion = <Clip extends Pick<ClipSummary, "start" | "end" | "status">>(
  suggestion: Pick<HighlightSuggestion, "start" | "end">,
  clips: ReadonlyArray<Clip>,
): Clip | undefined =>
  clips.find((clip) => clip.status !== "failed" && near(clip.start, suggestion.start) && near(clip.end, suggestion.end));

/** The API takes titles of up to this many characters. */
const TITLE_MAX = 100;

/** A suggested clip's title: its label and the moment, e.g. "Clip that! at 12:41". */
export const suggestionTitle = (suggestion: Pick<HighlightSuggestion, "label" | "at">): string => {
  const when = ` at ${formatTime(suggestion.at, false)}`;
  // A long label gives way, never the time: the time is what tells two of them apart.
  return `${(suggestion.label.trim() || "Highlight").slice(0, TITLE_MAX - when.length).trimEnd()}${when}`;
};

/** A suggestion in one line: label, the moment, the range. */
export const suggestionLine = (suggestion: Pick<HighlightSuggestion, "label" | "at" | "start" | "end">): string =>
  `${suggestion.label} · ${formatTime(suggestion.at, false)} · ${formatTime(suggestion.start, false)} to ${formatTime(suggestion.end, false)}`;
