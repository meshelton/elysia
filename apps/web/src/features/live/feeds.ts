/**
 * Reading the room: which tracks are cameras, which are game feeds, and
 * which of them this browser should be receiving.
 *
 * What a track is comes from `feedKindOf` in core, the same function the
 * server uses to tag recordings, so the page and the archive always agree.
 */
import { feedKindOf, feedLabelOf, type TrackKind } from "@smash-clips/core";
import type { RoomPerson, RoomTrack } from "./room.ts";

/** What a published track is and what to call it. `kind` is undefined for a track that is not a feed. */
export const feedOf = (
  track: Pick<RoomTrack, "source" | "name">,
  ownerName: string,
): { kind: TrackKind | undefined; label: string } => ({
  kind: feedKindOf(track),
  label: feedLabelOf(track, ownerName),
});

const isVideo = (track: RoomTrack) => {
  const source = track.source.toLowerCase();
  return source === "camera" || source === "screen_share";
};

/** The person's webcam. A capture card is also a camera to LiveKit, so "the first camera track" would be wrong. */
export const cameraOf = (person: RoomPerson): RoomTrack | undefined =>
  person.tracks.find((track) => feedKindOf(track) === "camera");

export const microphoneOf = (person: RoomPerson): RoomTrack | undefined =>
  person.tracks.find((track) => feedKindOf(track) === "mic");

export interface GameFeed {
  /** The video track's sid. */
  readonly id: string;
  readonly label: string;
  readonly ownerIdentity: string;
  readonly ownerName: string;
  readonly isLocal: boolean;
  readonly video: RoomTrack;
  /** A screen share's sound, when it has any. */
  readonly audio?: RoomTrack;
}

/** Every game feed in the room: capture cards and screen shares. */
export const gameFeeds = (people: ReadonlyArray<RoomPerson>): GameFeed[] =>
  people.flatMap((person) =>
    person.tracks
      .filter((track) => isVideo(track) && feedKindOf(track) === "game")
      .map((video): GameFeed => {
        const screen = video.source.toLowerCase() === "screen_share";
        // A person has one screen share at a time, so its sound is their one screen-audio track.
        const audio = screen
          ? person.tracks.find((track) => track.source.toLowerCase() === "screen_share_audio")
          : undefined;
        return {
          id: video.sid,
          label: feedLabelOf(video, person.name),
          ownerIdentity: person.identity,
          ownerName: person.name,
          isLocal: person.isLocal,
          video,
          ...(audio ? { audio } : {}),
        };
      }),
  );

/** The feed's name in the picker. Two people can both call theirs "Game", so say whose it is. */
export const feedPickerLabel = (feed: GameFeed): string => {
  const screen = feed.video.source.toLowerCase() === "screen_share";
  if (screen) return feed.isLocal ? "Your screen" : feed.label;
  return feed.isLocal ? `${feed.label} (yours)` : `${feed.label} (${feed.ownerName})`;
};

/**
 * What to change so this browser receives exactly what it should: every
 * camera and microphone, and only the game feed being watched (DESIGN.md
 * "Who receives what"). Game feeds are several megabits each, so nobody
 * downloads one they are not looking at.
 */
export const subscriptionChanges = (
  people: ReadonlyArray<RoomPerson>,
  watchedFeedId: string | undefined,
): Array<{ sid: string; subscribed: boolean }> => {
  const watched = gameFeeds(people).find((feed) => feed.id === watchedFeedId && !feed.isLocal);
  const watchedSids = new Set(watched ? [watched.video.sid, ...(watched.audio ? [watched.audio.sid] : [])] : []);
  const changes: Array<{ sid: string; subscribed: boolean }> = [];
  for (const person of people) {
    if (person.isLocal) continue;
    for (const track of person.tracks) {
      const kind = feedKindOf(track);
      const want = kind === "camera" || kind === "mic" || (kind === "game" && watchedSids.has(track.sid));
      if (track.wanted !== want) changes.push({ sid: track.sid, subscribed: want });
    }
  }
  return changes;
};
