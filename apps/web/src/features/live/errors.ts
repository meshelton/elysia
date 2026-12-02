/** Turning what the API, the browser and LiveKit throw into plain words. */
import type { EndReason } from "./room.ts";

const field = (error: unknown, key: "_tag" | "name" | "message" | "code"): string | undefined => {
  if (typeof error !== "object" || error === null || !(key in error)) return undefined;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
};

/** `live.join` answers this while the media server is off. */
export const isServiceUnavailable = (error: unknown): boolean => field(error, "_tag") === "ServiceUnavailable";

export const MEDIA_SERVER_OFF = "The live room is off. An admin needs to start the media server.";

/** A failed API call. */
export const apiErrorMessage = (error: unknown): string => {
  const tag = field(error, "_tag");
  if (tag === "ServiceUnavailable") return MEDIA_SERVER_OFF;
  // The live endpoints answer NotFound when no session is being recorded.
  if (tag === "NotFound") return "Nothing is being recorded yet. Turn on a camera, microphone or game feed first.";
  if (tag === "BadRequest") return "The server refused that. It may already have been done.";
  if (tag === "Unauthorized") return "You are signed out. Sign in again.";
  if (tag === "Forbidden") return "You are not allowed to do that.";
  return "The server could not be reached. Check your connection and try again.";
};

export type MediaThing = "camera" | "microphone" | "capture card" | "screen";

/**
 * A failed attempt to open a device or share a screen. Browsers report these
 * as a `DOMException` whose `name` says what happened.
 */
export const mediaErrorMessage = (error: unknown, thing: MediaThing): string => {
  const name = field(error, "name");
  if (thing === "screen") {
    // Closing the browser's picker and refusing permission look the same to the page.
    if (name === "NotAllowedError" || name === "AbortError") return "Screen sharing was cancelled or blocked.";
    if (name === "DeviceUnsupportedError") return "This browser cannot share a screen.";
    return "The screen could not be shared. Try again.";
  }
  if (name === "NotAllowedError" || name === "SecurityError") {
    return `The browser blocked the ${thing}. Allow it for this site in the address bar, then try again.`;
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return `No ${thing} was found. Check that it is plugged in.`;
  }
  if (name === "NotReadableError" || name === "AbortError") {
    return `The ${thing} could not be opened. Another program may be using it.`;
  }
  return `The ${thing} could not be started. Try again.`;
};

/**
 * A failed connection to the room itself. On the relay the page and the
 * server can disagree about the protocol's version, when the page was
 * loaded before a release (`PageOutOfDate` from `backend.ts`, or the
 * relay's own `version` refusal).
 */
export const connectErrorMessage = (error: unknown): string => {
  if (field(error, "name") === "PageOutOfDate" || field(error, "code") === "version") {
    return "The live room has been updated since this page was loaded. Reload the page, then join again.";
  }
  return "The live room could not be reached. Check your connection and try again.";
};

/** Why we are out of the room, for the reasons that need saying. */
export const endedMessage = (reason: EndReason): string | undefined => {
  if (reason === "lost") return "The connection to the live room was lost.";
  if (reason === "removed") return "You were removed from the live room.";
  if (reason === "elsewhere") return "You joined the live room from another tab or device, so this one left.";
  return undefined;
};
