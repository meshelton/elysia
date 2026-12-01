/**
 * Reading the room: who is a person, which tracks are cameras, which are
 * game feeds, and which of them this browser should be receiving.
 *
 * What a track is comes from `feedOfTrack` in core, the same function the
 * server uses to tag recordings, so the page and the archive always agree.
 */
import { feedKindOf, feedLabelOf, feedOfTrack, isFeedIdentity, ownerOfIdentity, type TrackKind } from "@smash-clips/core";
import type { RoomPerson, RoomTrack } from "./room.ts";

/** What a person's published track is and what to call it. `kind` is undefined for a track that is not a feed. */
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

/**
 * The people in the room. A feed from OBS joins as a participant of its own
 * (`feed:<user id>:<feed key>`); it is somebody's game, not somebody.
 */
export const peopleIn = (everyone: ReadonlyArray<RoomPerson>): RoomPerson[] =>
  everyone.filter((participant) => !isFeedIdentity(participant.identity));

/** The person's webcam. A capture card is also a camera to LiveKit, so "the first camera track" would be wrong. */
export const cameraOf = (person: RoomPerson): RoomTrack | undefined =>
  person.tracks.find((track) => feedKindOf(track) === "camera");

export const microphoneOf = (person: RoomPerson): RoomTrack | undefined =>
  person.tracks.find((track) => feedKindOf(track) === "mic");

export interface GameFeed {
  /** The video track's sid. */
  readonly id: string;
  readonly label: string;
  /** The participant the tracks come from: the owner, or the feed's own participant when it comes from OBS. */
  readonly publisherIdentity: string;
  readonly ownerName: string;
  /** Published by this browser. */
  readonly isLocal: boolean;
  /** Ours: published by this browser, or our own feed from OBS. */
  readonly mine: boolean;
  /** Sent by OBS through the desktop companion, not by anyone's browser. */
  readonly fromObs: boolean;
  readonly video: RoomTrack;
  /** The feed's sound, when it has any: a screen share's, or the game's own from OBS. */
  readonly audio?: RoomTrack;
}

/** Every game feed in the room: capture cards, screen shares and feeds from OBS. */
export const gameFeeds = (everyone: ReadonlyArray<RoomPerson>): GameFeed[] => {
  const me = everyone.find((participant) => participant.isLocal)?.identity;
  return everyone.flatMap((person): GameFeed[] => {
    if (isFeedIdentity(person.identity)) {
      // One feed per participant: its picture, and its sound if OBS sends any.
      // Its name is the owner's (the server sets it when it makes the feed).
      const video = person.tracks.find(isVideo);
      const label = video && feedOfTrack(person.identity, video, person.name)?.label;
      if (video === undefined || label === undefined) return [];
      const audio = person.tracks.find(
        (track) => !isVideo(track) && feedOfTrack(person.identity, track, person.name) !== undefined,
      );
      return [
        {
          id: video.sid,
          label,
          publisherIdentity: person.identity,
          ownerName: person.name,
          isLocal: false,
          mine: ownerOfIdentity(person.identity) === me,
          fromObs: true,
          video,
          ...(audio ? { audio } : {}),
        },
      ];
    }
    return person.tracks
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
          publisherIdentity: person.identity,
          ownerName: person.name,
          isLocal: person.isLocal,
          mine: person.isLocal,
          fromObs: false,
          video,
          ...(audio ? { audio } : {}),
        };
      });
  });
};

/** The feed's name in the picker. Two people can both call theirs "Game", so say whose it is. */
export const feedPickerLabel = (feed: GameFeed): string => {
  const screen = !feed.fromObs && feed.video.source.toLowerCase() === "screen_share";
  if (screen) return feed.isLocal ? "Your screen" : feed.label;
  return feed.mine ? `${feed.label} (yours)` : `${feed.label} (${feed.ownerName})`;
};

/**
 * What to change so this browser receives exactly what it should: every
 * camera and microphone, and only the game feed being watched (DESIGN.md
 * "Who receives what"). Game feeds are several megabits each, so nobody
 * downloads one they are not looking at.
 */
export const subscriptionChanges = (
  everyone: ReadonlyArray<RoomPerson>,
  watchedFeedId: string | undefined,
): Array<{ sid: string; subscribed: boolean }> => {
  const watched = gameFeeds(everyone).find((feed) => feed.id === watchedFeedId && !feed.isLocal);
  // Our own feed from OBS can be watched, to check what the others see, but
  // not heard: the game is already playing on this computer.
  const watchedAudio = watched?.audio && !watched.mine ? [watched.audio.sid] : [];
  const watchedSids = new Set(watched ? [watched.video.sid, ...watchedAudio] : []);
  const changes: Array<{ sid: string; subscribed: boolean }> = [];
  for (const person of everyone) {
    if (person.isLocal) continue;
    for (const track of person.tracks) {
      const kind = feedOfTrack(person.identity, track, person.name)?.kind;
      const want = kind === "camera" || kind === "mic" || (kind === "game" && watchedSids.has(track.sid));
      if (track.wanted !== want) changes.push({ sid: track.sid, subscribed: want });
    }
  }
  return changes;
};
