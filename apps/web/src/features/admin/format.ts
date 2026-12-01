/**
 * Plain functions the admin page uses to turn API values into words:
 * sizes, dates, invite states and error reasons. No React here, so they are
 * tested directly.
 */
import type { Invite } from "@smash-clips/core";

/**
 * A size in the units a person reads: KB, MB with no decimals, GB with one.
 * Decimal units (1 GB = 1e9 bytes), as storage providers bill.
 *
 * The thresholds sit half a unit below the round number so that a value never
 * prints as "1000 MB" or "1000 KB": it moves up a unit instead.
 */
export function formatBytes(bytes: number): string {
  if (!(bytes > 0)) return "0 KB";
  if (bytes >= 999_500_000) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 999_500) return `${Math.round(bytes / 1e6)} MB`;
  // Anything stored takes some space, so a few bytes still read as 1 KB.
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

/** A timestamp as a date in the reader's locale, or the raw text if it cannot be parsed. */
export function formatDate(timestamp: string): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? timestamp : date.toLocaleDateString();
}

export type InviteState = "open" | "used" | "expired";

/**
 * Where an invite stands. "Used" wins over "expired": an invite that someone
 * signed up with stays used after its expiry date passes.
 */
export function inviteState(invite: Pick<Invite, "expiresAt" | "usedByUserId">, now: Date): InviteState {
  if (invite.usedByUserId !== undefined) return "used";
  return Date.parse(invite.expiresAt) <= now.getTime() ? "expired" : "open";
}

/**
 * The invite link as something that can be pasted anywhere. The server may
 * answer with a path (`/signup?invite=…`); a bare path is useless in a chat
 * message, so it is completed with this site's origin.
 */
export function absoluteUrl(url: string, origin: string): string {
  return url.startsWith("/") ? origin + url : url;
}

/** `1 clip`, `3 clips`. */
export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Titles are 1 to 100 characters (`Title` in the core package). */
export const TITLE_MAX = 100;

/**
 * The title to send for a rename, or why it cannot be sent. Checked here so
 * the admin gets a plain sentence instead of a schema error from the client.
 */
export function checkTitle(input: string): { ok: true; title: string } | { ok: false; reason: string } {
  const title = input.trim();
  if (title.length === 0) return { ok: false, reason: "A name cannot be empty." };
  if (title.length > TITLE_MAX) return { ok: false, reason: `A name can be at most ${TITLE_MAX} characters.` };
  return { ok: true, title };
}

/**
 * The API's errors carry a tag and no text, so the words are chosen here.
 * `refused` is what a 400 or 403 means for the change being made, when the
 * caller knows something more specific than the default.
 */
export function errorReason(error: unknown, refused?: string): string {
  const tag = typeof error === "object" && error !== null && "_tag" in error ? error._tag : undefined;
  switch (tag) {
    case "NotFound":
      return "It no longer exists. It may already have been deleted.";
    case "BadRequest":
      return refused ?? "The server refused that change.";
    case "Forbidden":
      return refused ?? "You are not allowed to do that.";
    case "Unauthorized":
      return "You are signed out. Sign in again to carry on.";
  }
  // A server may still send words of its own (a transport error does).
  if (error instanceof Error && error.message.trim() !== "") return error.message;
  return "Something went wrong. Try again.";
}
