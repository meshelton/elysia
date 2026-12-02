import {
  describeRelayTrack,
  feedIdentity,
  type RelayOrigin,
  type RelayPeer,
  type RelaySource,
  type RelayTrack,
} from "@smash-clips/core";
import { describe, expect, it } from "vitest";
import { cameraOf, gameFeeds, microphoneOf, peopleIn, subscriptionChanges } from "../src/features/live/feeds.ts";
import {
  applyChange,
  emptyRoom,
  findTrack,
  peopleOf,
  type RelayRoomModel,
  type RoomChange,
} from "../src/features/live/relay/roomState.ts";

const trackId = (n: number) => `5f0c1c5e-0000-4000-8000-${String(n).padStart(12, "0")}` as RelayTrack["id"];

const track = (
  n: number,
  peer: { id: string; name: string },
  source: RelaySource,
  origin: RelayOrigin = "device",
  label?: string,
): RelayTrack => ({
  id: trackId(n),
  peerId: peer.id,
  source,
  origin,
  ...describeRelayTrack({ source, origin, ownerName: peer.name, label }),
  paused: false,
});

const person = (id: string, name: string, tracks: RelayTrack[] = []): RelayPeer => ({
  id,
  userId: id,
  name,
  kind: "person",
  tracks,
});

const kim = { id: "u-kim", name: "Kim" };
const sam = { id: "u-sam", name: "Sam" };

const note = <E extends Exclude<RoomChange, { event: "snapshot" }>["event"]>(
  event: E,
  data: Extract<RoomChange, { event: E }>["data"],
): RoomChange => ({ type: "notification", event, data }) as RoomChange;

/** A room with Kim (us) and Sam, who has a camera and a microphone. */
const room = (): RelayRoomModel =>
  applyChange(emptyRoom(kim.id), {
    event: "snapshot",
    data: {
      selfId: kim.id,
      room: {
        peers: [person(sam.id, sam.name, [track(1, sam, "camera"), track(2, sam, "mic")]), person(kim.id, kim.name)],
        speaking: [],
      },
    },
  });

const nothing = { wanted: new Set<string>(), ready: new Set<string>() };

describe("the room from the snapshot", () => {
  it("lists ourselves first, whatever order the relay gave", () => {
    const people = peopleOf(room(), nothing);
    expect(people.map((each) => [each.identity, each.name, each.isLocal])).toEqual([
      ["u-kim", "Kim", true],
      ["u-sam", "Sam", false],
    ]);
  });

  it("describes tracks in LiveKit's words, so the page reads them as it always has", () => {
    const [, other] = peopleOf(room(), nothing);
    expect(other!.tracks).toEqual([
      { sid: trackId(1), source: "camera", name: "", muted: false, wanted: false, ready: false },
      { sid: trackId(2), source: "microphone", name: "", muted: false, wanted: false, ready: false },
    ]);
    expect(cameraOf(other!)?.sid).toBe(trackId(1));
    expect(microphoneOf(other!)?.sid).toBe(trackId(2));
  });

  it("marks what this browser asked for and what has arrived; our own tracks are always both", () => {
    const model = applyChange(room(), note("trackStarted", { track: track(3, kim, "camera") }));
    const [me, other] = peopleOf(model, { wanted: new Set([trackId(1), trackId(2)]), ready: new Set([trackId(1)]) });
    expect(me!.tracks.map((each) => [each.wanted, each.ready])).toEqual([[true, true]]);
    expect(other!.tracks.map((each) => [each.wanted, each.ready])).toEqual([
      [true, true],
      [true, false],
    ]);
  });

  it("falls back to the id for a peer with no name", () => {
    const model = applyChange(room(), note("peerJoined", { peer: person("u-ann", "") }));
    expect(peopleOf(model, nothing).at(-1)?.name).toBe("u-ann");
  });

  it("a later snapshot replaces everything, as after a dropped socket", () => {
    const again: RoomChange = {
      event: "snapshot",
      data: { selfId: kim.id, room: { peers: [person(kim.id, kim.name)], speaking: [kim.id] } },
    };
    const people = peopleOf(applyChange(room(), again), nothing);
    expect(people.map((each) => [each.identity, each.speaking])).toEqual([["u-kim", true]]);
  });
});

describe("each notification", () => {
  it("peerJoined adds someone, with what they publish at that moment", () => {
    const ann = { id: "u-ann", name: "Ann" };
    const model = applyChange(room(), note("peerJoined", { peer: person(ann.id, ann.name, [track(5, ann, "mic")]) }));
    const people = peopleOf(model, nothing);
    expect(people.map((each) => each.identity)).toEqual(["u-kim", "u-sam", "u-ann"]);
    expect(people[2]!.tracks.map((each) => each.source)).toEqual(["microphone"]);
  });

  it("peerJoined for someone already there replaces them and keeps their place", () => {
    const before = applyChange(room(), note("peerJoined", { peer: person("u-ann", "Ann") }));
    const after = applyChange(before, note("peerJoined", { peer: person(sam.id, "Sam again") }));
    const people = peopleOf(after, nothing);
    expect(people.map((each) => each.name)).toEqual(["Kim", "Sam again", "Ann"]);
    expect(people[1]!.tracks).toEqual([]);
  });

  it("peerLeft takes someone out with their tracks, and out of the speakers", () => {
    const speaking = applyChange(room(), note("speaking", { peerIds: [sam.id] }));
    const model = applyChange(speaking, note("peerLeft", { peerId: sam.id }));
    expect(peopleOf(model, nothing).map((each) => each.identity)).toEqual(["u-kim"]);
    expect(model.speaking).toEqual([]);
    expect(findTrack(model, trackId(1))).toBeUndefined();
  });

  it("trackStarted adds a track to its owner", () => {
    const model = applyChange(room(), note("trackStarted", { track: track(7, sam, "game", "device", "Switch") }));
    const feeds = gameFeeds(peopleOf(model, nothing));
    expect(feeds.map((feed) => [feed.id, feed.label, feed.ownerName, feed.mine])).toEqual([
      [trackId(7), "Switch", "Sam", false],
    ]);
  });

  it("trackEnded removes it", () => {
    const model = applyChange(room(), note("trackEnded", { peerId: sam.id, trackId: trackId(1) }));
    expect(peopleOf(model, nothing)[1]!.tracks.map((each) => each.sid)).toEqual([trackId(2)]);
  });

  it("trackPaused mutes and unmutes, whoever owns the track", () => {
    const paused = applyChange(room(), note("trackPaused", { trackId: trackId(2), paused: true }));
    expect(microphoneOf(peopleOf(paused, nothing)[1]!)?.muted).toBe(true);
    const resumed = applyChange(paused, note("trackPaused", { trackId: trackId(2), paused: false }));
    expect(microphoneOf(peopleOf(resumed, nothing)[1]!)?.muted).toBe(false);
  });

  it("speaking replaces the list each time", () => {
    const first = applyChange(room(), note("speaking", { peerIds: [sam.id, kim.id] }));
    expect(peopleOf(first, nothing).map((each) => each.speaking)).toEqual([true, true]);
    const second = applyChange(first, note("speaking", { peerIds: [] }));
    expect(peopleOf(second, nothing).map((each) => each.speaking)).toEqual([false, false]);
  });
});

describe("messages that cannot be placed", () => {
  const model = room();
  const ghost = { id: "u-ghost", name: "Ghost" };

  it.each<[string, RoomChange]>([
    ["a track of someone who is not here", note("trackStarted", { track: track(9, ghost, "camera") })],
    ["the end of a track nobody has", note("trackEnded", { peerId: sam.id, trackId: trackId(99) })],
    ["the end of a track of someone who is not here", note("trackEnded", { peerId: ghost.id, trackId: trackId(1) })],
    ["someone leaving who is not here", note("peerLeft", { peerId: ghost.id })],
    ["a pause of a track nobody has", note("trackPaused", { trackId: trackId(99), paused: true })],
    ["a pause that changes nothing", note("trackPaused", { trackId: trackId(1), paused: false })],
    ["the same speakers again", note("speaking", { peerIds: [] })],
  ])("%s changes nothing, and says so by returning the same room", (_name, change) => {
    expect(applyChange(model, change)).toBe(model);
  });

  it("a track announced twice is there once", () => {
    const again = applyChange(model, note("trackStarted", { track: { ...track(1, sam, "camera"), paused: true } }));
    const tracks = peopleOf(again, nothing)[1]!.tracks;
    expect(tracks.map((each) => each.sid)).toEqual([trackId(1), trackId(2)]);
    expect(tracks[0]!.muted).toBe(true);
  });

  it("a track ended twice, then its owner leaving, then news of the track again, leave the room whole", () => {
    let now = applyChange(model, note("trackEnded", { peerId: sam.id, trackId: trackId(1) }));
    now = applyChange(now, note("trackEnded", { peerId: sam.id, trackId: trackId(1) }));
    now = applyChange(now, note("peerLeft", { peerId: sam.id }));
    now = applyChange(now, note("trackPaused", { trackId: trackId(2), paused: true }));
    now = applyChange(now, note("trackStarted", { track: track(1, sam, "camera") }));
    expect(peopleOf(now, nothing)).toEqual([
      { identity: "u-kim", name: "Kim", isLocal: true, speaking: false, tracks: [] },
    ]);
  });
});

describe("the page's own reading of a relay room (feeds.ts, unchanged)", () => {
  it("a feed from OBS is a game feed of its owner and not a person", () => {
    const feed = { id: feedIdentity(kim.id, "0b5d7f0e-0000-4000-8000-000000000001"), name: kim.name };
    const peer: RelayPeer = {
      id: feed.id,
      userId: kim.id,
      name: kim.name,
      kind: "feed",
      tracks: [track(20, feed, "game", "obs", "Factorio"), track(21, feed, "game-audio", "obs", "Factorio")],
    };
    const everyone = peopleOf(applyChange(room(), note("peerJoined", { peer })), nothing);
    expect(peopleIn(everyone).map((each) => each.identity)).toEqual(["u-kim", "u-sam"]);
    const [obs] = gameFeeds(everyone);
    expect(obs).toMatchObject({
      id: trackId(20),
      label: "Factorio",
      ownerName: "Kim",
      fromObs: true,
      isLocal: false,
      mine: true,
      publisherIdentity: feed.id,
    });
    expect(obs!.audio?.sid).toBe(trackId(21));
  });

  it("a screen share brings its sound, and a capture card has none", () => {
    let model = applyChange(room(), note("trackStarted", { track: track(30, sam, "game", "screen") }));
    model = applyChange(model, note("trackStarted", { track: track(31, sam, "game-audio", "screen") }));
    model = applyChange(model, note("trackStarted", { track: track(32, sam, "game", "device", "Switch") }));
    const feeds = gameFeeds(peopleOf(model, nothing));
    expect(feeds.map((feed) => [feed.label, feed.audio?.sid])).toEqual([
      ["Sam's screen", trackId(31)],
      ["Switch", undefined],
    ]);
  });

  it("asks for every camera and microphone, and a game feed only once it is picked", () => {
    const model = applyChange(room(), note("trackStarted", { track: track(32, sam, "game", "device", "Switch") }));
    const everyone = peopleOf(model, nothing);
    expect(subscriptionChanges(everyone, undefined)).toEqual([
      { sid: trackId(1), subscribed: true },
      { sid: trackId(2), subscribed: true },
    ]);
    const receiving = { wanted: new Set<string>([trackId(1), trackId(2)]), ready: new Set<string>() };
    expect(subscriptionChanges(peopleOf(model, receiving), trackId(32))).toEqual([
      { sid: trackId(32), subscribed: true },
    ]);
  });
});
