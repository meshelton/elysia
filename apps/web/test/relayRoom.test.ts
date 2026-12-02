/**
 * The relay room, end to end as far as it goes without media: the real
 * `createRelayRoom`, real WebSockets, a relay that speaks the contract
 * (`support/fakeRelay.ts`) and a browser that does nothing
 * (`support/fakeBrowser.ts`). What the page shows is read the way the page
 * reads it, through `feeds.ts`.
 */
import { gameTrackName } from "@smash-clips/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cameraOf,
  gameFeeds,
  microphoneOf,
  peopleIn,
  subscriptionChanges,
} from "../src/features/live/feeds.ts";
import { CAMERA_PUBLISH, captureCardPublish, SCREEN_PUBLISH } from "../src/features/live/publish.ts";
import { createRelayRoom, type RelayRoomOptions } from "../src/features/live/relay/relayRoom.ts";
import { signalErrorCode } from "../src/features/live/relay/signal.ts";
import type { LiveRoom, RoomPerson } from "../src/features/live/room.ts";
import { type FakeBrowser, fakeBrowser, fakeElement, type FakeSender } from "./support/fakeBrowser.ts";
import { FakeRelay } from "./support/fakeRelay.ts";

/** Everything that waits, made short. The real waits are tested with fake clocks in `relaySignal.test.ts`. */
const FAST: RelayRoomOptions = {
  signal: { requestMs: 1000, pingMs: 1000, graceMs: 300, retryFirstMs: 10, retryLongestMs: 40, leaveMs: 200 },
  ice: { disconnectedMs: 40, waitMs: 30, giveUpMs: 200 },
  receiveRetryMs: 10,
};

const kim = { userId: "u-kim", name: "Kim" };
const sam = { userId: "u-sam", name: "Sam" };

interface Tab extends FakeBrowser {
  readonly room: LiveRoom;
}

let relay: FakeRelay;
let tabs: Tab[];

const tab = (): Tab => {
  const browser = fakeBrowser();
  const opened = { ...browser, room: createRelayRoom(browser.deps, FAST) };
  tabs.push(opened);
  return opened;
};

/** A tab that has joined the room. */
const enter = async (who = kim, more: Parameters<FakeRelay["token"]>[1] = {}): Promise<Tab> => {
  const opened = tab();
  await opened.room.connect(relay.url, await relay.token(who, more));
  return opened;
};

const soon = <T>(check: () => T): Promise<T> => vi.waitFor(check, { timeout: 3000, interval: 5 });

const me = (room: LiveRoom): RoomPerson => room.state().people.find((person) => person.isLocal)!;
const them = (room: LiveRoom, identity: string): RoomPerson | undefined =>
  room.state().people.find((person) => person.identity === identity);
const sender = (opened: Tab, index = -1): FakeSender => opened.engine.transport("send")!.senders.at(index)!;

/** What `RoomView` does on every change: ask for exactly what should be received. */
const follow = (room: LiveRoom, watchedFeedId?: string) => {
  for (const change of subscriptionChanges(room.state().people, watchedFeedId)) {
    room.setSubscribed(change.sid, change.subscribed);
  }
};

beforeEach(async () => {
  relay = await FakeRelay.start();
  tabs = [];
});
afterEach(async () => {
  for (const opened of tabs) await opened.room.disconnect().catch(() => {});
  await relay.stop();
  vi.restoreAllMocks();
});

describe("joining", () => {
  it("joins with the token, loads the router's capabilities and shows who is there, ourselves first", async () => {
    relay.enter(sam.userId, sam.name);
    const track = relay.publish(sam.userId, { source: "camera" });
    const { room, engine } = tab();
    const phases: string[] = [];
    room.on(() => phases.push(room.state().phase));
    expect(room.state()).toEqual({ phase: "idle", people: [], audioBlocked: false });

    const token = await relay.token(kim);
    await room.connect(relay.url, token);

    expect(relay.requestsOf("join")).toEqual([{ version: 1, token }]);
    expect(engine.loaded).toEqual({ codecs: [{ mimeType: "video/H264" }, { mimeType: "audio/opus" }] });
    expect([...new Set(phases)]).toEqual(["connecting", "connected"]);
    expect(room.state().people).toEqual([
      { identity: "u-kim", name: "Kim", isLocal: true, speaking: false, tracks: [] },
      {
        identity: "u-sam",
        name: "Sam",
        isLocal: false,
        speaking: false,
        tracks: [{ sid: track.id, source: "camera", name: "", muted: false, wanted: false, ready: false }],
      },
    ]);
    // Nothing is sent or received until someone asks.
    expect(engine.transports).toEqual([]);
  });

  it("gives the same state object until something changes", async () => {
    const { room } = await enter();
    const before = room.state();
    expect(room.state()).toBe(before);
    relay.enter(sam.userId, sam.name);
    await soon(() => expect(room.state()).not.toBe(before));
  });

  it.each<[string, () => Promise<string>, string]>([
    ["a token that is not the API's", async () => `${await relay.token(kim)}x`, "unauthorized"],
    ["a token that has run out", () => relay.token(kim, { lifeSeconds: -1 }), "expired"],
    ["a token for a room that is not open", () => relay.token(kim, { room: crypto.randomUUID() }), "no-room"],
  ])("rejects with %s and goes back to idle", async (_name, token, code) => {
    const { room, engine } = tab();
    const error = await room.connect(relay.url, await token()).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(signalErrorCode(error)).toBe(code);
    expect(room.state()).toEqual({ phase: "idle", people: [], audioBlocked: false });
    expect(engine.loaded).toBeUndefined();
    expect(relay.has(kim.userId)).toBe(false);
  });

  it("rejects when nothing answers at the address", async () => {
    const { room } = tab();
    const url = relay.url;
    await relay.stop();
    await expect(room.connect(url, "token")).rejects.toMatchObject({ code: "dropped" });
    expect(room.state().phase).toBe("idle");
  });

  it("leaves the relay again when the browser cannot load the router's capabilities", async () => {
    const { room, engine } = tab();
    engine.load = async () => {
      throw new Error("UnsupportedError");
    };
    await expect(room.connect(relay.url, await relay.token(kim))).rejects.toThrow("UnsupportedError");
    expect(room.state().phase).toBe("idle");
    await soon(() => expect(relay.has(kim.userId)).toBe(false));
  });
});

describe("who is in the room", () => {
  it("follows people coming and going, their tracks, mutes and speaking", async () => {
    const { room } = await enter();

    relay.enter(sam.userId, sam.name);
    await soon(() => expect(them(room, sam.userId)).toBeDefined());

    const camera = relay.publish(sam.userId, { source: "camera" });
    const microphone = relay.publish(sam.userId, { source: "mic" });
    await soon(() => expect(them(room, sam.userId)!.tracks).toHaveLength(2));
    expect(cameraOf(them(room, sam.userId)!)?.sid).toBe(camera.id);
    expect(microphoneOf(them(room, sam.userId)!)?.sid).toBe(microphone.id);

    relay.pause(microphone.id, true);
    await soon(() => expect(microphoneOf(them(room, sam.userId)!)?.muted).toBe(true));
    relay.pause(microphone.id, false);
    await soon(() => expect(microphoneOf(them(room, sam.userId)!)?.muted).toBe(false));

    relay.speaking([sam.userId, kim.userId]);
    await soon(() => expect(room.state().people.map((person) => person.speaking)).toEqual([true, true]));
    relay.speaking([]);
    await soon(() => expect(room.state().people.map((person) => person.speaking)).toEqual([false, false]));

    relay.endTrack(camera.id);
    await soon(() => expect(cameraOf(them(room, sam.userId)!)).toBeUndefined());

    relay.leave(sam.userId);
    await soon(() => expect(room.state().people.map((person) => person.identity)).toEqual(["u-kim"]));
  });

  it("shows two tabs each other", async () => {
    const first = await enter(kim);
    const second = await enter(sam);
    await soon(() => expect(first.room.state().people.map((person) => person.name)).toEqual(["Kim", "Sam"]));
    expect(second.room.state().people.map((person) => person.name)).toEqual(["Sam", "Kim"]);

    await second.room.setMicrophone(true, "mic-1");
    await soon(() => expect(microphoneOf(them(first.room, sam.userId)!)).toBeDefined());
    await second.room.disconnect();
    await soon(() => expect(first.room.state().people.map((person) => person.name)).toEqual(["Kim"]));
  });

  it("carries on past messages it cannot read or place", async () => {
    const { room } = await enter();
    relay.sendRaw(kim.userId, "not json at all");
    relay.sendRaw(kim.userId, JSON.stringify({ type: "notification", event: "roomRenamed", data: { name: "Friday" } }));
    relay.sendRaw(
      kim.userId,
      JSON.stringify({ type: "notification", event: "trackPaused", data: { trackId: crypto.randomUUID(), paused: true } }),
    );
    relay.sendRaw(kim.userId, JSON.stringify({ type: "notification", event: "peerLeft", data: { peerId: "u-nobody" } }));
    relay.sendRaw(kim.userId, JSON.stringify({ type: "response", id: 99_999, ok: true, data: {} }));
    relay.enter(sam.userId, sam.name);
    await soon(() => expect(room.state().people.map((person) => person.name)).toEqual(["Kim", "Sam"]));
    expect(room.state().phase).toBe("connected");
  });
});

describe("camera and microphone", () => {
  it("publishes the camera in H.264's two sizes, holding its resolution", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);

    expect(opened.capture.opened.map((track) => track.from)).toEqual(["camera:cam-1"]);
    expect(opened.capture.sizes).toEqual([{ width: 1280, height: 720, frameRate: 30 }]);
    expect(relay.requestsOf("createTransport")).toEqual([{ direction: "send" }]);
    expect(relay.requestsOf("connectTransport")).toHaveLength(1);
    expect(relay.requestsOf("produce")).toEqual([
      {
        transportId: opened.engine.transport("send")!.id,
        kind: "video",
        rtpParameters: { fake: true },
        source: "camera",
        origin: "device",
      },
    ]);
    // A quarter-size copy for thumbnails, and the full picture as the page's settings have it.
    expect(sender(opened).options.layers).toEqual([
      { rid: "q", scaleResolutionDownBy: 4, maxBitrate: 200_000, maxFramerate: 30 },
      { rid: "f", scaleResolutionDownBy: 1, maxBitrate: 1_700_000, maxFramerate: 30 },
    ]);
    expect(sender(opened).options.degradationPreference).toBe("maintain-resolution");

    const [published] = relay.tracksOf(kim.userId);
    expect(published).toMatchObject({ source: "camera", origin: "device", label: "Kim", paused: false });
    expect(me(opened.room).tracks).toEqual([
      { sid: published!.id, source: "camera", name: "", muted: false, wanted: true, ready: true },
    ]);
  });

  it("turns the camera off by pausing it and letting the device go, and on again on the same track", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    const trackId = me(opened.room).tracks[0]!.sid;

    await opened.room.setCamera(false, "cam-1", CAMERA_PUBLISH);
    expect(relay.requestsOf("pauseTrack")).toEqual([{ trackId }]);
    expect(cameraOf(me(opened.room))?.muted).toBe(true);
    expect(sender(opened).paused).toBe(true);
    // The camera's light goes off: nothing holds the device.
    expect(opened.capture.live()).toEqual([]);
    expect(sender(opened).track).toBeNull();
    expect(relay.tracksOf(kim.userId)[0]!.paused).toBe(true);

    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    expect(relay.requestsOf("resumeTrack")).toEqual([{ trackId }]);
    expect(cameraOf(me(opened.room))).toMatchObject({ sid: trackId, muted: false });
    expect(sender(opened).paused).toBe(false);
    expect(opened.capture.live()).toEqual(["camera:cam-1"]);
    expect(sender(opened).track?.from).toBe("camera:cam-1");
    // Still one published track: off and on did not publish again.
    expect(relay.requestsOf("produce")).toHaveLength(1);
  });

  it("switches camera without publishing again or telling the relay", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    const before = relay.requests.length;
    await opened.room.setCamera(true, "cam-2", CAMERA_PUBLISH);
    expect(sender(opened).track?.from).toBe("camera:cam-2");
    expect(opened.capture.live()).toEqual(["camera:cam-2"]);
    expect(relay.requests.length).toBe(before);
    // Asking for the camera that is already in use opens nothing.
    await opened.room.setCamera(true, "cam-2", CAMERA_PUBLISH);
    expect(opened.capture.opened).toHaveLength(2);
  });

  // Seen with two real (fake) devices against the real relay (D45): the others got the new camera, and our own
  // tile went on showing the old device's track, which had been stopped: a frozen picture of ourselves.
  it("moves our own picture to the new camera when the camera is switched", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    const trackId = cameraOf(me(opened.room))!.sid;
    const tile = {} as HTMLVideoElement;
    const stage = {} as HTMLVideoElement;
    const offTile = opened.room.attach(trackId, tile);
    const offStage = opened.room.attach(trackId, stage);
    expect(opened.playback.shown.get(tile)?.from).toBe("camera:cam-1");

    await opened.room.setCamera(true, "cam-2", CAMERA_PUBLISH);
    expect(opened.playback.shown.get(tile)?.from).toBe("camera:cam-2");
    expect(opened.playback.shown.get(stage)?.from).toBe("camera:cam-2");

    // An element that was let go is not picked up again by a later switch.
    offStage();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    expect(opened.playback.shown.get(tile)?.from).toBe("camera:cam-1");
    expect(opened.playback.shown.has(stage)).toBe(false);
    offTile();
    expect(opened.playback.shown.size).toBe(0);
  });

  it("mutes the microphone by pausing it and keeps the device, so unmuting is instant", async () => {
    const opened = await enter();
    await opened.room.setMicrophone(true, "mic-1");
    expect(relay.requestsOf("produce")[0]).toMatchObject({ kind: "audio", source: "mic", origin: "device" });
    // A voice goes up in one channel.
    expect(sender(opened).options.stereo).toBeUndefined();
    const trackId = microphoneOf(me(opened.room))!.sid;

    await opened.room.setMicrophone(false, "mic-1");
    expect(relay.requestsOf("pauseTrack")).toEqual([{ trackId }]);
    expect(microphoneOf(me(opened.room))?.muted).toBe(true);
    expect(opened.capture.live()).toEqual(["microphone:mic-1"]);

    await opened.room.setMicrophone(true, "mic-1");
    expect(relay.requestsOf("resumeTrack")).toEqual([{ trackId }]);
    expect(microphoneOf(me(opened.room))?.muted).toBe(false);
    expect(opened.capture.opened).toHaveLength(1);

    await opened.room.setMicrophone(true, "mic-2");
    expect(sender(opened).track?.from).toBe("microphone:mic-2");
    expect(opened.capture.live()).toEqual(["microphone:mic-2"]);
    expect(relay.requestsOf("produce")).toHaveLength(1);
  });

  it("sends camera and microphone over one transport", async () => {
    const opened = await enter();
    await Promise.all([opened.room.setMicrophone(true, "mic-1"), opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH)]);
    expect(relay.requestsOf("createTransport")).toEqual([{ direction: "send" }]);
    expect(me(opened.room).tracks.map((track) => track.source)).toEqual(["microphone", "camera"]);
  });

  it("passes the browser's own error on when a device will not open, and publishes nothing", async () => {
    const opened = await enter();
    opened.capture.failNext = new DOMException("in use", "NotReadableError");
    await expect(opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH)).rejects.toMatchObject({ name: "NotReadableError" });
    expect(me(opened.room).tracks).toEqual([]);
    expect(relay.requestsOf("produce")).toEqual([]);
    // The next try works.
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    expect(cameraOf(me(opened.room))).toBeDefined();
  });

  it("lets the device go when the relay refuses the track", async () => {
    const opened = await enter();
    relay.failNext("produce", "internal");
    await expect(opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH)).rejects.toMatchObject({ code: "internal" });
    expect(opened.capture.live()).toEqual([]);
    expect(me(opened.room).tracks).toEqual([]);
  });

  it("shows a camera as off when it is unplugged", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    opened.capture.opened[0]!.end();
    await soon(() => expect(cameraOf(me(opened.room))?.muted).toBe(true));
    expect(relay.requestsOf("pauseTrack")).toHaveLength(1);
    // Turning it on again opens a device afresh.
    await opened.room.setCamera(true, "cam-2", CAMERA_PUBLISH);
    expect(cameraOf(me(opened.room))?.muted).toBe(false);
    expect(opened.capture.live()).toEqual(["camera:cam-2"]);
  });

  it("does not open a device for something the token does not allow", async () => {
    const opened = await enter(kim, { publish: ["mic"] });
    await expect(opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH)).rejects.toMatchObject({ code: "forbidden" });
    expect(opened.capture.opened).toEqual([]);
    await opened.room.setMicrophone(true, "mic-1");
    expect(microphoneOf(me(opened.room))).toBeDefined();
  });
});

describe("game feeds", () => {
  it("publishes a capture card as a game feed under its label, in one size", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    await opened.room.publishCaptureCard("cam-2", captureCardPublish("  Switch "));

    expect(relay.requestsOf("produce")[1]).toMatchObject({ kind: "video", source: "game", origin: "device", label: "Switch" });
    expect(sender(opened).options.layers).toEqual([{ maxBitrate: 8_000_000, maxFramerate: 60 }]);
    expect(sender(opened).options.degradationPreference).toBe("maintain-resolution");
    expect(opened.capture.sizes.at(-1)).toEqual({ width: 1920, height: 1080, frameRate: 60 });
    expect(relay.tracksOf(kim.userId)[1]).toMatchObject({ source: "game", feed: "Switch", label: "Switch" });

    // To the page it is what it is on LiveKit: a camera named `game:<label>`.
    const feeds = gameFeeds(opened.room.state().people);
    expect(feeds).toHaveLength(1);
    expect(feeds[0]).toMatchObject({ label: "Switch", isLocal: true, mine: true, fromObs: false });
    expect(feeds[0]!.video).toMatchObject({ source: "camera", name: gameTrackName("Switch") });
    // And the webcam is still the webcam.
    expect(cameraOf(me(opened.room))?.name).toBe("");
  });

  it("shares a screen with its sound, and stops both together", async () => {
    const opened = await enter();
    await opened.room.shareScreen(SCREEN_PUBLISH);

    expect(relay.requestsOf("produce").map((data) => [data.kind, data.source, data.origin])).toEqual([
      ["video", "game", "screen"],
      ["audio", "game-audio", "screen"],
    ]);
    // Game sound goes up in two channels.
    expect(sender(opened).options.stereo).toBe(true);
    const [feed] = gameFeeds(opened.room.state().people);
    expect(feed).toMatchObject({ label: "Kim's screen", isLocal: true });
    expect(feed!.video.source).toBe("screen_share");
    expect(feed!.audio?.source).toBe("screen_share_audio");

    await opened.room.stopFeed(feed!.id);
    expect(relay.requestsOf("closeTrack")).toEqual([{ trackId: feed!.video.sid }, { trackId: feed!.audio!.sid }]);
    expect(me(opened.room).tracks).toEqual([]);
    expect(relay.tracksOf(kim.userId)).toEqual([]);
    expect(opened.capture.live()).toEqual([]);
    expect(opened.engine.transport("send")!.senders.map((each) => each.closed)).toEqual([true, true]);
  });

  it("shares a screen without sound when the browser gives none", async () => {
    const opened = await enter();
    opened.capture.screenHasAudio = false;
    await opened.room.shareScreen(SCREEN_PUBLISH);
    expect(relay.requestsOf("produce")).toHaveLength(1);
    expect(gameFeeds(opened.room.state().people)[0]!.audio).toBeUndefined();
  });

  it("stops the share when the browser's own “Stop sharing” is pressed", async () => {
    const opened = await enter();
    await opened.room.shareScreen(SCREEN_PUBLISH);
    opened.capture.opened[0]!.end();
    await soon(() => expect(me(opened.room).tracks).toEqual([]));
    expect(relay.tracksOf(kim.userId)).toEqual([]);
    expect(opened.capture.live()).toEqual([]);
  });

  it("stops one capture card and leaves the other, and the camera, alone", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    await opened.room.publishCaptureCard("cam-2", captureCardPublish("Switch"));
    await opened.room.publishCaptureCard("cam-3", captureCardPublish("Player 2"));
    const [first] = gameFeeds(opened.room.state().people);
    await opened.room.stopFeed(first!.id);
    expect(gameFeeds(opened.room.state().people).map((feed) => feed.label)).toEqual(["Player 2"]);
    expect(opened.capture.live()).toEqual(["camera:cam-1", "camera:cam-3"]);
    // A feed that is not there is nothing to stop.
    await opened.room.stopFeed(first!.id);
    expect(relay.requestsOf("closeTrack")).toHaveLength(1);
  });

  it("keeps the feed when the relay will not stop it, so the page can say so and try again", async () => {
    const opened = await enter();
    await opened.room.publishCaptureCard("cam-2", captureCardPublish("Switch"));
    const [feed] = gameFeeds(opened.room.state().people);
    relay.failNext("closeTrack", "internal");
    await expect(opened.room.stopFeed(feed!.id)).rejects.toMatchObject({ code: "internal" });
    expect(gameFeeds(opened.room.state().people)).toHaveLength(1);
    await opened.room.stopFeed(feed!.id);
    expect(gameFeeds(opened.room.state().people)).toEqual([]);
  });

  it("shows a feed from OBS as its owner's game feed and not as a person", async () => {
    const opened = await enter();
    relay.enter(sam.userId, sam.name);
    const mine = relay.obsFeed(kim.userId, kim.name, "Factorio");
    const theirs = relay.obsFeed(sam.userId, sam.name, "Factorio");
    await soon(() => expect(gameFeeds(opened.room.state().people)).toHaveLength(2));

    const everyone = opened.room.state().people;
    expect(peopleIn(everyone).map((person) => person.name)).toEqual(["Kim", "Sam"]);
    expect(gameFeeds(everyone)).toMatchObject([
      { id: mine.video.id, label: "Factorio", ownerName: "Kim", mine: true, isLocal: false, fromObs: true },
      { id: theirs.video.id, label: "Factorio", ownerName: "Sam", mine: false, isLocal: false, fromObs: true },
    ]);
    expect(gameFeeds(everyone).map((feed) => feed.audio?.sid)).toEqual([mine.audio.id, theirs.audio.id]);

    // Watching our own feed from OBS brings its picture but not its sound, as on LiveKit.
    follow(opened.room, mine.video.id);
    await soon(() => expect(relay.consumersOf(kim.userId).map((consumer) => consumer.trackId)).toEqual([mine.video.id]));

    // The companion stops the feed: it goes, and nobody left the room.
    relay.leave(theirs.peerId);
    await soon(() => expect(gameFeeds(opened.room.state().people)).toHaveLength(1));
    expect(peopleIn(opened.room.state().people)).toHaveLength(2);
  });
});

describe("watching", () => {
  /** Kim in the room with Sam, who has a camera, a microphone and a capture card. */
  const withSam = async () => {
    relay.enter(sam.userId, sam.name);
    const camera = relay.publish(sam.userId, { source: "camera" });
    const microphone = relay.publish(sam.userId, { source: "mic" });
    const game = relay.publish(sam.userId, { source: "game", label: "Switch" });
    const opened = await enter();
    return { ...opened, camera, microphone, game };
  };
  const ready = (room: LiveRoom) =>
    them(room, sam.userId)!
      .tracks.filter((track) => track.ready)
      .map((track) => track.sid);

  it("receives cameras and microphones as the page asks, and a game feed only when it is picked", async () => {
    const { room, engine, playback, camera, microphone, game } = await withSam();
    expect(relay.consumersOf(kim.userId)).toEqual([]);

    follow(room);
    // Asked for at once, there when the media is.
    expect(them(room, sam.userId)!.tracks.map((track) => [track.wanted, track.ready])).toEqual([
      [true, false],
      [true, false],
      [false, false],
    ]);
    await soon(() => expect(ready(room)).toEqual([camera.id, microphone.id]));

    expect(relay.requestsOf("createTransport")).toEqual([{ direction: "recv" }]);
    const transportId = engine.transport("recv")!.id;
    expect(relay.requestsOf("consume")).toEqual(
      expect.arrayContaining([
        { transportId, trackId: camera.id, rtpCapabilities: { codecs: ["fake"] } },
        { transportId, trackId: microphone.id, rtpCapabilities: { codecs: ["fake"] } },
      ]),
    );
    // The relay makes consumers paused; both were started.
    expect(relay.consumersOf(kim.userId).map((consumer) => [consumer.trackId, consumer.paused])).toEqual(
      expect.arrayContaining([
        [camera.id, false],
        [microphone.id, false],
      ]),
    );
    expect(relay.consumersOf(kim.userId)).toHaveLength(2);
    // The voice plays without an element on the page; the picture does not play as sound.
    expect(playback.playing().map((sound) => sound.track.from)).toEqual([`remote:${microphone.id}`]);

    follow(room, game.id);
    await soon(() => expect(ready(room)).toContain(game.id));
    expect(relay.consumersOf(kim.userId)).toHaveLength(3);

    // Looking away gives the feed up; the camera and voice stay.
    follow(room, undefined);
    await soon(() => expect(relay.consumersOf(kim.userId)).toHaveLength(2));
    expect(ready(room)).toEqual([camera.id, microphone.id]);
    expect(engine.transport("recv")!.receivers.find((receiver) => receiver.trackId === game.id)!.closed).toBe(true);
    expect(relay.requestsOf("closeConsumer")).toHaveLength(1);
  });

  it("asks for the small copy of a camera before anything flows, and never sets layers on a game feed", async () => {
    const { room, camera, game } = await withSam();
    follow(room, game.id);
    await soon(() => expect(ready(room)).toHaveLength(3));

    const consumers = relay.consumersOf(kim.userId);
    expect(consumers.find((consumer) => consumer.trackId === camera.id)?.spatialLayer).toBe(0);
    expect(consumers.find((consumer) => consumer.trackId === game.id)?.spatialLayer).toBeUndefined();
    expect(relay.requestsOf("setPreferredLayers")).toHaveLength(1);
    // In that order: the layer is chosen while the consumer is still paused.
    const methods = relay.requests.map((request) => request.method);
    expect(methods.indexOf("setPreferredLayers")).toBeLessThan(methods.lastIndexOf("resumeConsumer"));
    const cameraConsumer = relay.requestsOf("setPreferredLayers")[0]!.consumerId;
    const resumed = relay.requestsOf("resumeConsumer").map((data) => data.consumerId);
    expect(relay.requests.findIndex((r) => r.method === "setPreferredLayers")).toBeLessThan(
      relay.requests.findIndex((r) => r.method === "resumeConsumer" && r.data.consumerId === cameraConsumer),
    );
    expect(resumed).toContain(cameraConsumer);
  });

  it("asks for the full picture only while a camera is drawn large", async () => {
    const { room, playback, camera } = await withSam();
    follow(room);
    await soon(() => expect(ready(room)).toHaveLength(2));
    const layer = () => relay.consumersOf(kim.userId).find((consumer) => consumer.trackId === camera.id)?.spatialLayer;

    const tile = fakeElement();
    const detach = room.attach(camera.id, tile);
    expect(playback.shown.get(tile)?.from).toBe(`remote:${camera.id}`);
    // A tile in the camera strip, even on a dense screen: the small copy will do.
    playback.setWidth(tile, 360);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(relay.requestsOf("setPreferredLayers")).toHaveLength(1);

    playback.setWidth(tile, 1280);
    await soon(() => expect(layer()).toBe(1));
    playback.setWidth(tile, 200);
    await soon(() => expect(layer()).toBe(0));

    // Shown twice: the larger one decides. Taken off the page: back to small.
    const large = fakeElement();
    const detachLarge = room.attach(camera.id, large);
    playback.setWidth(large, 900);
    await soon(() => expect(layer()).toBe(1));
    detachLarge();
    await soon(() => expect(layer()).toBe(0));
    detach();
    expect(playback.shown.size).toBe(0);
  });

  it("shows our own camera from the device, and nothing for a track that is not there", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    const element = fakeElement();
    const detach = opened.room.attach(cameraOf(me(opened.room))!.sid, element);
    expect(opened.playback.shown.get(element)?.from).toBe("camera:cam-1");
    detach();
    expect(opened.playback.shown.size).toBe(0);
    opened.room.attach("no-such-track", element)();
    expect(opened.playback.shown.size).toBe(0);
  });

  it("lets go of a track when it ends, without asking the relay to close what it already closed", async () => {
    const { room, engine, playback, camera, microphone } = await withSam();
    follow(room);
    await soon(() => expect(ready(room)).toHaveLength(2));

    relay.endTrack(microphone.id);
    await soon(() => expect(playback.playing()).toEqual([]));
    expect(engine.transport("recv")!.receivers.find((receiver) => receiver.trackId === microphone.id)!.closed).toBe(true);

    relay.leave(sam.userId);
    await soon(() => expect(engine.transport("recv")!.receivers.every((receiver) => receiver.closed)).toBe(true));
    expect(relay.requestsOf("closeConsumer")).toEqual([]);
    expect(room.state().people).toHaveLength(1);
    void camera;
  });

  it("sets a person's voice and a game's sound apart, and remembers a volume set before the sound arrives", async () => {
    relay.enter(sam.userId, sam.name);
    const voice = relay.publish(sam.userId, { source: "mic" });
    relay.publish(sam.userId, { source: "game", origin: "screen" });
    const sound = relay.publish(sam.userId, { source: "game-audio", origin: "screen" });
    const obs = relay.obsFeed(sam.userId, sam.name, "Factorio");
    const { room, playback } = await enter();

    room.setVolume(sam.userId, "voice", 0.25);
    follow(room, gameFeeds(room.state().people)[0]!.id);
    await soon(() => expect(playback.playing()).toHaveLength(2));
    const volumeOf = (trackId: string) => playback.playing().find((each) => each.track.from === `remote:${trackId}`)?.volume;
    expect(volumeOf(voice.id)).toBe(0.25);
    expect(volumeOf(sound.id)).toBe(1);

    room.setVolume(sam.userId, "game", 0.5);
    expect(volumeOf(sound.id)).toBe(0.5);
    expect(volumeOf(voice.id)).toBe(0.25);

    // A feed from OBS has its own identity, and its sound is the game's.
    follow(room, obs.video.id);
    await soon(() => expect(volumeOf(obs.audio.id)).toBe(1));
    room.setVolume(obs.peerId, "game", 0.1);
    expect(volumeOf(obs.audio.id)).toBe(0.1);
    expect(volumeOf(voice.id)).toBe(0.25);
  });

  it("reports sound held back by the browser, and asks for it on a click", async () => {
    const { room, playback } = await withSam();
    follow(room);
    playback.block();
    expect(room.state().audioBlocked).toBe(true);
    await room.startAudio();
    expect(playback.unblocked).toBe(1);
    expect(room.state().audioBlocked).toBe(false);
  });

  it("tries again when the relay fails to hand a track over", async () => {
    const { room, camera } = await withSam();
    relay.failNext("consume", "internal");
    room.setSubscribed(camera.id, true);
    await soon(() => expect(ready(room)).toEqual([camera.id]));
    expect(relay.requestsOf("consume")).toHaveLength(2);
  });

  it("leaves a track that cannot be received as asked for and not ready, without asking for ever", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { room, camera } = await withSam();
    relay.failNext("consume", "invalid");
    room.setSubscribed(camera.id, true);
    await soon(() => expect(warn).toHaveBeenCalled());
    expect(cameraOf(them(room, sam.userId)!)).toMatchObject({ wanted: true, ready: false });
    // The page asks for nothing more: what it wants and what is asked for agree.
    expect(subscriptionChanges(room.state().people, undefined).map((change) => change.sid)).not.toContain(camera.id);
    expect(relay.requestsOf("consume")).toHaveLength(1);
  });

  it("asks for nothing when the token does not allow watching", async () => {
    relay.enter(sam.userId, sam.name);
    const camera = relay.publish(sam.userId, { source: "camera" });
    const { room, engine } = await enter(kim, { watch: false });
    room.setSubscribed(camera.id, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(relay.requestsOf("consume")).toEqual([]);
    expect(engine.transports).toEqual([]);
  });

  it("ends up with what was asked for last when the page changes its mind quickly", async () => {
    const { room, game } = await withSam();
    // Changing its mind before anything was sent costs the relay nothing.
    room.setSubscribed(game.id, true);
    room.setSubscribed(game.id, false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(relay.requestsOf("consume")).toEqual([]);

    // Changing it while the track is on its way: the track arrives, and is given up again.
    room.setSubscribed(game.id, true);
    await soon(() => expect(relay.requestsOf("consume")).toHaveLength(1));
    room.setSubscribed(game.id, false);
    room.setSubscribed(game.id, true);
    room.setSubscribed(game.id, false);
    await soon(() => expect(relay.requestsOf("closeConsumer")).toHaveLength(1));
    expect(relay.consumersOf(kim.userId)).toEqual([]);
    expect(ready(room)).toEqual([]);

    room.setSubscribed(game.id, true);
    await soon(() => expect(ready(room)).toEqual([game.id]));
    expect(relay.consumersOf(kim.userId)).toHaveLength(1);
  });
});

describe("the end of our stay", () => {
  const ended = (room: LiveRoom) => room.state();

  it("leaves: tells the relay, lets every device go, and reports `left`", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    await opened.room.setMicrophone(true, "mic-1");
    await opened.room.disconnect();

    expect(ended(opened.room)).toEqual({ phase: "ended", ended: "left", people: [], audioBlocked: false });
    expect(relay.requestsOf("leave")).toHaveLength(1);
    expect(relay.has(kim.userId)).toBe(false);
    expect(opened.capture.live()).toEqual([]);
    expect(opened.engine.transports.map((transport) => transport.closed)).toEqual([true]);
    // Leaving twice is leaving once.
    await opened.room.disconnect();
    expect(relay.requestsOf("leave")).toHaveLength(1);
  });

  it("is told when the night is stopped", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    relay.closeRoom();
    await soon(() => expect(ended(opened.room)).toMatchObject({ phase: "ended", ended: "closed", people: [] }));
    expect(opened.capture.live()).toEqual([]);
    // No coming back: the socket's closing is not a drop.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(relay.requestsOf("join")).toHaveLength(1);
  });

  it("is told when an admin removes us", async () => {
    const opened = await enter();
    relay.remove(kim.userId);
    await soon(() => expect(ended(opened.room)).toMatchObject({ phase: "ended", ended: "removed" }));
  });

  it("gives way to a second tab of the same account", async () => {
    const first = await enter(kim);
    await first.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    const second = await enter(kim);
    await soon(() => expect(ended(first.room)).toMatchObject({ phase: "ended", ended: "elsewhere" }));
    expect(first.capture.live()).toEqual([]);
    expect(second.room.state().phase).toBe("connected");
    // The second tab sees one Kim, with nothing published yet.
    await soon(() =>
      expect(second.room.state().people).toEqual([
        { identity: "u-kim", name: "Kim", isLocal: true, speaking: false, tracks: [] },
      ]),
    );
    // The first does not fight for the place.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(second.room.state().phase).toBe("connected");
    expect(relay.requestsOf("join")).toHaveLength(2);
  });

  it("says goodbye when the page is closed, so the relay does not hold our place", async () => {
    const opened = await enter();
    opened.hide();
    await soon(() => expect(relay.has(kim.userId)).toBe(false));
    expect(ended(opened.room)).toMatchObject({ phase: "ended", ended: "left" });
  });

  it("refuses to publish or watch once it is over", async () => {
    const opened = await enter();
    await opened.room.disconnect();
    await expect(opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH)).rejects.toMatchObject({ code: "closed" });
    await expect(opened.room.shareScreen(SCREEN_PUBLISH)).rejects.toMatchObject({ code: "closed" });
    expect(opened.capture.opened).toEqual([]);
    opened.room.setSubscribed("anything", true);
    expect(opened.room.attach("anything", fakeElement())).toBeTypeOf("function");
  });

  it("gives up a join that is in flight when the page is left", async () => {
    const { room } = tab();
    const connecting = room.connect(relay.url, await relay.token(kim));
    await room.disconnect();
    await expect(connecting).rejects.toMatchObject({ code: "closed" });
    expect(room.state().phase).toBe("idle");
    await soon(() => expect(relay.has(kim.userId)).toBe(false));
  });
});

describe("a dropped socket", () => {
  it("says it is reconnecting, takes its place back, and carries on with the same tracks", async () => {
    relay.enter(sam.userId, sam.name);
    const voice = relay.publish(sam.userId, { source: "mic" });
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    follow(opened.room);
    await soon(() => expect(opened.playback.playing()).toHaveLength(1));
    const camera = cameraOf(me(opened.room))!.sid;
    const phases: string[] = [];
    opened.room.on(() => phases.push(opened.room.state().phase));

    relay.drop(kim.userId);
    await soon(() => expect(phases).toContain("reconnecting"));
    await soon(() => expect(opened.room.state().phase).toBe("connected"));

    expect(relay.requestsOf("join")).toHaveLength(2);
    expect(relay.requestsOf("join")[1]).toEqual({ version: 1, resume: expect.any(String) });
    // Nothing was published or asked for again: media never went over the socket.
    expect(cameraOf(me(opened.room))).toMatchObject({ sid: camera, muted: false });
    expect(relay.requestsOf("produce")).toHaveLength(1);
    expect(relay.requestsOf("consume")).toHaveLength(1);
    expect(opened.capture.live()).toEqual(["camera:cam-1"]);
    expect(opened.playback.playing().map((sound) => sound.track.from)).toEqual([`remote:${voice.id}`]);
    expect(opened.engine.transports.map((transport) => transport.closed)).toEqual([false, false]);

    // And the room's news flows again.
    relay.speaking([sam.userId]);
    await soon(() => expect(them(opened.room, sam.userId)!.speaking).toBe(true));
  });

  it("catches up with what happened while it was away", async () => {
    relay.enter(sam.userId, sam.name);
    const voice = relay.publish(sam.userId, { source: "mic" });
    const camera = relay.publish(sam.userId, { source: "camera" });
    const opened = await enter();
    follow(opened.room);
    await soon(() => expect(relay.consumersOf(kim.userId)).toHaveLength(2));

    relay.refuseSockets(true);
    relay.drop(kim.userId);
    await soon(() => expect(opened.room.state().phase).toBe("reconnecting"));
    // Meanwhile: Sam's camera ends, Sam mutes, and Ann comes in with a microphone.
    relay.endTrack(camera.id);
    relay.pause(voice.id, true);
    relay.enter("u-ann", "Ann");
    const annVoice = relay.publish("u-ann", { source: "mic" });
    relay.refuseSockets(false);

    await soon(() => expect(opened.room.state().phase).toBe("connected"));
    expect(opened.room.state().people.map((person) => person.name)).toEqual(["Kim", "Sam", "Ann"]);
    expect(them(opened.room, sam.userId)!.tracks).toMatchObject([{ sid: voice.id, muted: true, ready: true }]);
    expect(opened.engine.transport("recv")!.receivers.find((each) => each.trackId === camera.id)!.closed).toBe(true);
    // The page then asks for the newcomer's microphone as it would for anyone's.
    follow(opened.room);
    await soon(() => expect(them(opened.room, "u-ann")!.tracks).toMatchObject([{ sid: annVoice.id, ready: true }]));
  });

  it("holds what the person does during the outage and does it once back", async () => {
    const opened = await enter();
    await opened.room.setMicrophone(true, "mic-1");
    relay.refuseSockets(true);
    relay.drop(kim.userId);
    await soon(() => expect(opened.room.state().phase).toBe("reconnecting"));
    const muting = opened.room.setMicrophone(false, "mic-1");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(relay.requestsOf("pauseTrack")).toEqual([]);
    relay.refuseSockets(false);
    await muting;
    expect(relay.tracksOf(kim.userId)[0]!.paused).toBe(true);
    expect(microphoneOf(me(opened.room))?.muted).toBe(true);
  });

  it("reports the room lost when the relay has given its place away, and lets everything go", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    relay.refuseSockets(true);
    relay.drop(kim.userId);
    await soon(() => expect(opened.room.state().phase).toBe("reconnecting"));
    // The grace time runs out on the relay: the peer is dropped and its key stops working.
    relay.leave(kim.userId);
    relay.refuseSockets(false);

    await soon(() => expect(opened.room.state()).toEqual({ phase: "ended", ended: "lost", people: [], audioBlocked: false }));
    expect(opened.capture.live()).toEqual([]);
    expect(opened.engine.transports.every((transport) => transport.closed)).toBe(true);
    // It stops trying.
    const tries = relay.requestsOf("join").length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(relay.requestsOf("join")).toHaveLength(tries);
  });

  it("learns on its way back that the night was stopped", async () => {
    const opened = await enter();
    relay.refuseSockets(true);
    relay.drop(kim.userId);
    await soon(() => expect(opened.room.state().phase).toBe("reconnecting"));
    relay.closeRoom();
    relay.failNext("join", "no-room");
    relay.refuseSockets(false);
    await soon(() => expect(opened.room.state()).toMatchObject({ phase: "ended", ended: "closed" }));
  });
});

describe("a media connection that stops working", () => {
  it("restarts ICE with new parameters from the relay, and says it is reconnecting meanwhile", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    const transport = opened.engine.transport("send")!;

    transport.setState("failed");
    expect(opened.room.state().phase).toBe("reconnecting");
    await soon(() => expect(transport.restarts).toHaveLength(1));
    expect(relay.requestsOf("restartIce")[0]).toEqual({ transportId: transport.id });
    expect(transport.restarts[0]).toMatchObject({ usernameFragment: "restart-1" });

    transport.setState("connected");
    expect(opened.room.state().phase).toBe("connected");
    // The camera is still published, the same track.
    expect(relay.requestsOf("produce")).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(relay.requestsOf("restartIce")).toHaveLength(1);
  });

  it("leaves a short interruption to mend itself", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    const transport = opened.engine.transport("send")!;
    transport.setState("disconnected");
    transport.setState("connected");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(relay.requestsOf("restartIce")).toEqual([]);
    expect(opened.room.state().phase).toBe("connected");
  });

  it("steps in when an interruption lasts, and tries more than once", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    const transport = opened.engine.transport("send")!;
    transport.setState("disconnected");
    expect(opened.room.state().phase).toBe("connected");
    await soon(() => expect(transport.restarts.length).toBeGreaterThanOrEqual(2));
    expect(opened.room.state().phase).toBe("reconnecting");
    transport.setState("connected");
    expect(opened.room.state().phase).toBe("connected");
  });

  it("reports the room lost when media does not come back, and gives its place up", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    opened.engine.transport("send")!.setState("failed");
    await soon(() => expect(opened.room.state()).toMatchObject({ phase: "ended", ended: "lost" }));
    expect(opened.capture.live()).toEqual([]);
    await soon(() => expect(relay.has(kim.userId)).toBe(false));
  });

  it("reports the room lost when the relay no longer has the transport", async () => {
    const opened = await enter();
    await opened.room.setCamera(true, "cam-1", CAMERA_PUBLISH);
    relay.failNext("restartIce", "not-found");
    opened.engine.transport("send")!.setState("failed");
    await soon(() => expect(opened.room.state()).toMatchObject({ phase: "ended", ended: "lost" }));
  });
});
