/** Times on the live page: a marker's position and how long a match has run. */
import type { Match } from "@smash-clips/core";

/** Seconds as a clock: `0:07`, `12:34`, `1:02:03`. */
export const formatClock = (seconds: number): string => {
  const whole = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const two = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${two(minutes)}:${two(whole % 60)}` : `${minutes}:${two(whole % 60)}`;
};

/**
 * When a match began, as a moment on this computer's clock (milliseconds).
 *
 * A match's start is a position on the session's timeline, so the real
 * moment is the session's start plus that. Before the page knows the
 * session's start, the moment it learned of the match is close enough.
 */
export const matchStartMs = (
  match: Pick<Match, "startedAt">,
  sessionStartedAt: string | undefined,
  learnedAtMs: number,
): number => {
  const sessionStart = sessionStartedAt === undefined ? Number.NaN : Date.parse(sessionStartedAt);
  return Number.isFinite(sessionStart) ? sessionStart + match.startedAt * 1000 : learnedAtMs;
};

/** How long a match has been running, in seconds. Never negative, whatever the two clocks say. */
export const matchRunningSeconds = (startMs: number, nowMs: number): number =>
  Math.max(0, Math.floor((nowMs - startMs) / 1000));

/** The match still being played, if there is one: the last one with no end. */
export const matchInProgress = <M extends Pick<Match, "endedAt">>(matches: ReadonlyArray<M>): M | undefined => {
  const last = matches[matches.length - 1];
  return last !== undefined && last.endedAt === undefined ? last : undefined;
};
