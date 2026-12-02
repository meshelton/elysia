/**
 * The live pass's decisions (DECISIONS.md D47), as plain functions: which
 * feed a night's detector watches, when a detector that stopped is started
 * again, and where the feed's time zero sits. `LiveDetection.ts` does what
 * these say.
 */
import { relayTrackOffsetSeconds, type RelayTrackFacts } from "@smash-clips/core";

/** The feed a live detector watches: a game picture and, when its publisher sends one, the same feed's sound. */
export interface LiveFeed {
  readonly picture: RelayTrackFacts;
  readonly sound?: RelayTrackFacts;
}

/**
 * The game feed of a night, from the tracks the relay has live: the game
 * picture published first (most nights have one game feed; a second one
 * is not watched), with the `game-audio` track of the same publisher and
 * feed. Undefined when no game picture is live.
 */
export const liveFeedOf = (tracks: ReadonlyArray<{ readonly track: RelayTrackFacts }>): LiveFeed | undefined => {
  const pictures = tracks
    .map((each) => each.track)
    .filter((track) => track.source === "game")
    .toSorted((a, b) => a.startedAtMs - b.startedAtMs || a.id.localeCompare(b.id));
  const picture = pictures[0];
  if (picture === undefined) return undefined;
  const sound = tracks
    .map((each) => each.track)
    .find((track) => track.source === "game-audio" && track.peerId === picture.peerId && track.feed === picture.feed);
  return sound === undefined ? { picture } : { picture, sound };
};

/** A feed's identity: when this changes (a new picture, sound that came or went), the detector starts over on the new feed. */
export const liveFeedKey = (feed: LiveFeed | undefined): string | undefined =>
  feed === undefined ? undefined : `${feed.picture.id}/${feed.sound?.id ?? "-"}`;

/**
 * Where the feed's own time zero (its picture track's start, on the relay's
 * clock) sits on the session's timeline, whose zero is the session's start
 * on the same clock (D41). The detector's times are on the feed's timeline;
 * `Detection.observe` adds this.
 */
export const liveOffsetSeconds = (sessionStartedAt: string, picture: RelayTrackFacts): number =>
  relayTrackOffsetSeconds(Date.parse(sessionStartedAt), picture.startedAtMs);

/**
 * How long to wait before starting a detector that stopped: at once the
 * first time, then doubling from two seconds to a minute for one that keeps
 * stopping. A detector that ran for five minutes starts the count again.
 */
export const restartDelayMs = (failuresInARow: number): number =>
  failuresInARow <= 0 ? 0 : Math.min(60_000, 2000 * 2 ** (failuresInARow - 1));

/** One run's failures in a row, given how long it ran. */
export const failuresAfter = (before: number, ranMs: number): number => (ranMs >= 5 * 60_000 ? 1 : before + 1);

/**
 * The local ports for a night's readers: the picture's RTP at `base + 4n`,
 * its RTCP after it, the sound's at `base + 4n + 2`. `n` is the slot the
 * night holds (one per night watched at once).
 */
export const readerPorts = (base: number, slot: number): { readonly picture: number; readonly sound: number } => ({
  picture: base + 4 * slot,
  sound: base + 4 * slot + 2,
});
