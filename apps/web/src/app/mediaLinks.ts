/**
 * Media links from the API are signed and stop working an hour after they
 * were made. A link this old is replaced before it is used, leaving a margin
 * for a download or a play that starts just before the hour is up.
 */
export const LINK_MAX_AGE_MS = 45 * 60 * 1000;

/** True when a link received at `receivedAt` should be fetched again before use. Times are in milliseconds. */
export const linkIsStale = (receivedAt: number, now: number): boolean => now - receivedAt >= LINK_MAX_AGE_MS;
