/** Turning what the API client rejects with into something to show. */

const tagOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
    ? error._tag
    : undefined;

/** The API's "you are not signed in": the sign-in ended while the page was open. */
export const isUnauthorized = (error: unknown): boolean => tagOf(error) === "Unauthorized";

/** The API's "does not exist or was deleted". */
export const isNotFound = (error: unknown): boolean => tagOf(error) === "NotFound";

export const errorMessage = (error: unknown): string => {
  const tag = tagOf(error);
  if (tag === "NotFound") return "That no longer exists.";
  if (tag === "BadRequest") return "The server refused that request.";
  if (tag === "Unauthorized") return "You are signed out. Sign in again to carry on.";
  if (tag === "Forbidden") return "You are not allowed to do that.";
  if (error instanceof Error && error.message) return error.message;
  return "Something went wrong. Try again.";
};
