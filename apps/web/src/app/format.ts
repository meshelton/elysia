/** Small pure helpers for the shell's pages: wording and formatting, kept out of the components so they can be tested. */
import type { SessionSummary } from "@smash-clips/core";

/** `75` -> `1:15`, `3725` -> `1:02:05`. Whole seconds; a list does not need more. */
export const formatDuration = (seconds: number): string => {
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
};

/** The day and time a session started, in the reader's own locale and time zone. */
export const formatStartedAt = (iso: string, locale?: string, timeZone?: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short", timeZone });
};

export const clipCountLabel = (count: number): string =>
  count === 0 ? "no clips" : count === 1 ? "1 clip" : `${count} clips`;

/** What to say about a session that cannot be watched yet. */
export const statusLabel = (status: Exclude<SessionSummary["status"], "ready">): string =>
  status === "recording" ? "Recording now" : "Processing";

/**
 * Where to send someone after signing in. `next` comes from the address bar,
 * so anyone can put anything there: only a path on this site is accepted,
 * never another site (`https://…`, `//evil.example`, `/\evil.example`).
 */
export const safeNext = (next: string | null | undefined, fallback: string): string =>
  next != null && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : fallback;

/** The sign-in address that returns to `from` afterwards. */
export const loginPathWithNext = (loginPath: string, from: string): string =>
  from === "/" ? loginPath : `${loginPath}?next=${encodeURIComponent(from)}`;
