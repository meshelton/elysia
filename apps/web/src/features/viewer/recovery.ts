/**
 * What to do when a video on the page fails.
 *
 * The usual cause is age: preview links are signed and expire after an hour,
 * so a seek to a part that was never loaded fails. Asking for the session
 * again gives fresh links. When fresh links fail too it is something else
 * (the file, the network), and asking again and again would only loop.
 */
export type MediaState =
  /** `refreshedAt`: when fresh links last arrived, in milliseconds. */
  | { readonly kind: "ok"; readonly refreshedAt?: number }
  | { readonly kind: "refreshing" }
  | { readonly kind: "failed"; readonly message: string };

/** A failure this soon after fresh links arrived is not an expiry. */
export const FRESH_LINK_MS = 60 * 1000;

export const onMediaError = (state: MediaState, now: number): "refresh" | "giveUp" | "ignore" => {
  // One refresh serves every video; several fail together when the links expire.
  if (state.kind !== "ok") return "ignore";
  if (state.refreshedAt !== undefined && now - state.refreshedAt < FRESH_LINK_MS) return "giveUp";
  return "refresh";
};
