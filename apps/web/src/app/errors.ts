/**
 * Turns whatever a failed API call rejected with into a sentence a person can
 * act on. The API client rejects with tagged errors (see `src/api.ts`): the
 * endpoint's own (`Unauthorized`, `NotFound`, …) or a transport error.
 */
const tagOf = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null) return undefined;
  const tag = (error as { _tag?: unknown })._tag;
  return typeof tag === "string" ? tag : undefined;
};

/** For an `HttpClientError`, the tag of what went wrong underneath (`TransportError`, `StatusCodeError`, …). */
const reasonTagOf = (error: unknown): string | undefined =>
  tagOf(error) === "HttpClientError" ? tagOf((error as { reason?: unknown }).reason) : undefined;

export const isUnauthorized = (error: unknown): boolean => tagOf(error) === "Unauthorized";
export const isForbidden = (error: unknown): boolean => tagOf(error) === "Forbidden";

export const describeError = (error: unknown): string => {
  switch (tagOf(error)) {
    case "Unauthorized":
      return "You are not signed in. Sign in and try again.";
    case "Forbidden":
      return "Your account is not allowed to do that.";
    case "NotFound":
      return "That could not be found. It may have been deleted.";
    case "BadRequest":
      return "The server refused that request.";
    case "HttpClientError":
      return reasonTagOf(error) === "TransportError"
        ? "Could not reach the server. Check your connection and try again."
        : "The server gave an unexpected answer. Try again in a moment.";
  }
  // `fetch` itself rejects with a TypeError when the network is down.
  if (error instanceof TypeError) return "Could not reach the server. Check your connection and try again.";
  const detail = error instanceof Error && error.message !== "" ? ` (${error.message})` : "";
  return `Something went wrong${detail}. Try again in a moment.`;
};
