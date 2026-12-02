/**
 * Who is in the room and what they publish, on the relay.
 *
 * The relay gives the page a snapshot when it joins and a notification for
 * every change after that (`packages/core/src/relay.ts`). This file keeps
 * the snapshot current, as a plain function from one state to the next, and
 * turns it into the `RoomPerson` list the page reads. No sockets, no WebRTC.
 */
import {
  liveKitTrackOf,
  type RelayNotification,
  type RelayPeer,
  type RelayRoomSnapshot,
  type RelayTrack,
} from "@smash-clips/core";
import type { RoomPerson, RoomTrack } from "../room.ts";

export interface RelayRoomModel {
  /** Our own peer id, which is our user id. */
  readonly selfId: string;
  /** Everyone, ourselves included, in the order they came in. */
  readonly peers: ReadonlyArray<RelayPeer>;
  /** The ids of the peers who are speaking. */
  readonly speaking: ReadonlyArray<string>;
}

/**
 * One change to the room. The notifications are the relay's, except `ended`,
 * which is about our stay and not about the room. The page also sends its
 * own changes through here (`trackStarted` and the rest for our own tracks),
 * because the relay does not notify a page of what it did itself.
 */
export type RoomChange =
  | { readonly event: "snapshot"; readonly data: { readonly selfId: string; readonly room: RelayRoomSnapshot } }
  | Exclude<RelayNotification, { event: "ended" }>;

export const emptyRoom = (selfId: string): RelayRoomModel => ({ selfId, peers: [], speaking: [] });

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

/** Change one peer's tracks; the same model back when that changes nothing. */
const withTracks = (
  model: RelayRoomModel,
  peerId: string,
  change: (tracks: ReadonlyArray<RelayTrack>) => ReadonlyArray<RelayTrack>,
): RelayRoomModel => {
  const peer = model.peers.find((candidate) => candidate.id === peerId);
  if (peer === undefined) return model;
  const tracks = change(peer.tracks);
  if (tracks === peer.tracks) return model;
  return { ...model, peers: model.peers.map((candidate) => (candidate === peer ? { ...peer, tracks } : candidate)) };
};

/**
 * The room after one change. Returns the same object when the change makes
 * no difference, so callers can tell. A change about someone or something
 * the model does not know (a track of a peer who has left, a track ended
 * twice) is ignored: the relay sends changes in order, but a page must not
 * break on a message it cannot place.
 */
export const applyChange = (model: RelayRoomModel, change: RoomChange): RelayRoomModel => {
  switch (change.event) {
    case "snapshot":
      return { selfId: change.data.selfId, peers: change.data.room.peers, speaking: change.data.room.speaking };

    case "peerJoined": {
      const { peer } = change.data;
      const known = model.peers.some((candidate) => candidate.id === peer.id);
      return {
        ...model,
        // Someone we already have keeps their place and is replaced whole.
        peers: known
          ? model.peers.map((candidate) => (candidate.id === peer.id ? peer : candidate))
          : [...model.peers, peer],
      };
    }

    case "peerLeft": {
      const { peerId } = change.data;
      if (!model.peers.some((peer) => peer.id === peerId)) return model;
      return {
        ...model,
        peers: model.peers.filter((peer) => peer.id !== peerId),
        speaking: model.speaking.filter((id) => id !== peerId),
      };
    }

    case "trackStarted": {
      const { track } = change.data;
      return withTracks(model, track.peerId, (tracks) =>
        tracks.some((known) => known.id === track.id)
          ? tracks.map((known) => (known.id === track.id ? track : known))
          : [...tracks, track],
      );
    }

    case "trackEnded": {
      const { peerId, trackId } = change.data;
      return withTracks(model, peerId, (tracks) =>
        tracks.some((track) => track.id === trackId) ? tracks.filter((track) => track.id !== trackId) : tracks,
      );
    }

    case "trackPaused": {
      const { trackId, paused } = change.data;
      const owner = model.peers.find((peer) => peer.tracks.some((track) => track.id === trackId));
      if (owner === undefined) return model;
      return withTracks(model, owner.id, (tracks) =>
        tracks.some((track) => track.id === trackId && track.paused !== paused)
          ? tracks.map((track) => (track.id === trackId ? { ...track, paused } : track))
          : tracks,
      );
    }

    case "speaking":
      return sameList(model.speaking, change.data.peerIds) ? model : { ...model, speaking: change.data.peerIds };
  }
};

/** A track of the room, by its id, whoever owns it. */
export const findTrack = (model: RelayRoomModel, trackId: string): RelayTrack | undefined => {
  for (const peer of model.peers) {
    const track = peer.tracks.find((candidate) => candidate.id === trackId);
    if (track) return track;
  }
  return undefined;
};

/** What this browser is doing with other people's tracks; the relay knows nothing of it. */
export interface Receiving {
  /** The tracks the page has asked for. */
  readonly wanted: ReadonlySet<string>;
  /** The tracks that have media to show or play. */
  readonly ready: ReadonlySet<string>;
}

const roomTrack = (track: RelayTrack, isLocal: boolean, receiving: Receiving): RoomTrack => ({
  sid: track.id,
  // LiveKit's source and name, so `feeds.ts` reads both backends the same way.
  ...liveKitTrackOf(track),
  muted: track.paused,
  wanted: isLocal || receiving.wanted.has(track.id),
  ready: isLocal || receiving.ready.has(track.id),
});

/** The room as the page reads it: ourselves first, then everyone else in the order they came. */
export const peopleOf = (model: RelayRoomModel, receiving: Receiving): RoomPerson[] => {
  const speaking = new Set(model.speaking);
  const person = (peer: RelayPeer): RoomPerson => {
    const isLocal = peer.id === model.selfId;
    return {
      identity: peer.id,
      name: peer.name || peer.id,
      isLocal,
      speaking: speaking.has(peer.id),
      tracks: peer.tracks.map((track) => roomTrack(track, isLocal, receiving)),
    };
  };
  return [
    ...model.peers.filter((peer) => peer.id === model.selfId).map(person),
    ...model.peers.filter((peer) => peer.id !== model.selfId).map(person),
  ];
};
