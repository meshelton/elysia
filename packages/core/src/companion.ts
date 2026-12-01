/**
 * The capture companion: what the room page, the server and the desktop app
 * agree on. The companion is Rust and cannot import this file, so this is
 * also the written contract it is built against. Change both together.
 *
 * How a feed goes live with OBS:
 *
 * 1. The room page asks `POST /api/live/obs-feeds` (signed in) with a label.
 *    The answer is a link, `smashclips://feed?site=<origin>&code=<code>`,
 *    which the page opens. The code is good once, for a few minutes.
 * 2. The companion opens on that link and trades the code in:
 *    `POST <site>/api/companion/feeds` with `{ "code": "…" }`. No cookie is
 *    sent; the code is the proof. The answer is a `CompanionFeed`: where OBS
 *    sends its stream, and a feed token for the two calls below.
 * 3. While streaming the companion asks `GET <site>/api/companion/feed` with
 *    `Authorization: Bearer <feedToken>` every few seconds. `ended` means the
 *    night is over and OBS should stop.
 * 4. When the person stops the feed themselves, the companion calls
 *    `DELETE <site>/api/companion/feed` with the same header.
 *
 * Answers are JSON. Errors are HTTP statuses: 401 for a code or token that
 * is wrong, used or out of date, 503 while the media server is off.
 */
import * as Schema from "effect/Schema";
import { Title } from "./events/common.ts";

/** The link scheme the companion registers with the operating system. */
export const COMPANION_SCHEME = "smashclips";

/** How long a link's code can be traded in for, in seconds. */
export const COMPANION_CODE_SECONDS = 5 * 60;

/** The link the room page opens to hand a feed to the companion. */
export const companionLink = (site: string, code: string): string =>
  `${COMPANION_SCHEME}://feed?site=${encodeURIComponent(site)}&code=${encodeURIComponent(code)}`;

/** What a companion link carries, or undefined when it is not one of ours. */
export const parseCompanionLink = (link: string): { readonly site: string; readonly code: string } | undefined => {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return undefined;
  }
  if (url.protocol !== `${COMPANION_SCHEME}:` || url.hostname !== "feed") return undefined;
  const site = url.searchParams.get("site");
  const code = url.searchParams.get("code");
  if (!site || !code) return undefined;
  let origin: URL;
  try {
    origin = new URL(site);
  } catch {
    return undefined;
  }
  // The site is an origin and nothing more: no path, no credentials.
  if (origin.protocol !== "https:" && origin.protocol !== "http:") return undefined;
  if (origin.origin !== site) return undefined;
  return { site, code };
};

/** `POST /api/live/obs-feeds` (signed in): the request. */
export const ObsFeedRequest = Schema.Struct({
  /** What the feed is called in the room and in the recording, e.g. the game's name. */
  label: Title,
});
export type ObsFeedRequest = typeof ObsFeedRequest.Type;

/** `POST /api/live/obs-feeds`: the answer. */
export const ObsFeedLink = Schema.Struct({
  /** A `smashclips://feed?…` link for the page to open. */
  link: Schema.String,
  /** How long the link works for, in seconds from now. */
  expiresInSeconds: Schema.Finite,
});
export type ObsFeedLink = typeof ObsFeedLink.Type;

/** `POST /api/companion/feeds`: the request. */
export const CompanionClaim = Schema.Struct({ code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)) });
export type CompanionClaim = typeof CompanionClaim.Type;

/** `POST /api/companion/feeds`: everything the companion needs to put one feed on air. */
export const CompanionFeed = Schema.Struct({
  label: Title,
  /** The name of the person the feed belongs to, to show in the companion. */
  ownerName: Schema.String,
  /** OBS's WHIP "Server" setting, e.g. `https://live.example.com/w`. */
  whipUrl: Schema.String,
  /** OBS's WHIP "Bearer Token" setting. */
  streamKey: Schema.String,
  /** For `GET` and `DELETE /api/companion/feed`. */
  feedToken: Schema.String,
  /** The video bitrate to send, in kbit/s. */
  videoBitrateKbps: Schema.Finite,
  /** Frames per second to send. */
  fps: Schema.Finite,
});
export type CompanionFeed = typeof CompanionFeed.Type;

/** `GET /api/companion/feed`: whether the night this feed belongs to is still on. */
export const CompanionFeedStatus = Schema.Struct({ state: Schema.Literals(["live", "ended"]) });
export type CompanionFeedStatus = typeof CompanionFeedStatus.Type;

/** DESIGN.md asks for 6 to 12 Mbit/s per game feed so HUD text stays readable. */
export const OBS_FEED_VIDEO_KBPS = 8000;
export const OBS_FEED_FPS = 60;

/**
 * A feed from OBS joins the room as its own participant, because a person's
 * browser already holds their identity. Its identity is
 * `feed:<userId>:<feedKey>`, so the owner can be read back from it.
 */
export const FEED_IDENTITY_PREFIX = "feed:";

export const feedIdentity = (userId: string, feedKey: string): string => `${FEED_IDENTITY_PREFIX}${userId}:${feedKey}`;

export const isFeedIdentity = (identity: string): boolean => identity.startsWith(FEED_IDENTITY_PREFIX);

/** The user a participant's tracks belong to: themselves, or the owner of an OBS feed. */
export const ownerOfIdentity = (identity: string): string => {
  if (!isFeedIdentity(identity)) return identity;
  const rest = identity.slice(FEED_IDENTITY_PREFIX.length);
  const end = rest.lastIndexOf(":");
  return end <= 0 ? rest : rest.slice(0, end);
};
