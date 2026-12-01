import { feedIdentity, gameTrackName, obsFeedKey } from "@smash-clips/core";
import { describe, expect, it } from "vitest";
import {
  apiErrorMessage,
  connectErrorMessage,
  endedMessage,
  isServiceUnavailable,
  MEDIA_SERVER_OFF,
  mediaErrorMessage,
} from "../src/features/live/errors.ts";
import {
  cameraOf,
  feedOf,
  feedPickerLabel,
  gameFeeds,
  microphoneOf,
  peopleIn,
  subscriptionChanges,
} from "../src/features/live/feeds.ts";
import { isClipShortcut, isTyping } from "../src/features/live/keyboard.ts";
import { CAMERA_PUBLISH, captureCardPublish, gameLabel, SCREEN_PUBLISH } from "../src/features/live/publish.ts";
import type { RoomPerson, RoomTrack } from "../src/features/live/room.ts";
import { formatClock, matchInProgress, matchRunningSeconds, matchStartMs } from "../src/features/live/time.ts";

const track = (sid: string, source: string, more: Partial<RoomTrack> = {}): RoomTrack => ({
  sid,
  source,
  name: "",
  muted: false,
  wanted: false,
  ready: false,
  ...more,
});
const person = (identity: string, tracks: RoomTrack[], isLocal = false): RoomPerson => ({
  identity,
  name: identity[0]!.toUpperCase() + identity.slice(1),
  isLocal,
  speaking: false,
  tracks,
});

describe("what a published track is", () => {
  it("is a camera, a microphone or a game feed, by source and name", () => {
    expect(feedOf({ source: "camera", name: "" }, "Kim")).toEqual({ kind: "camera", label: "Kim" });
    expect(feedOf({ source: "microphone", name: "" }, "Kim")).toEqual({ kind: "mic", label: "Kim" });
    expect(feedOf({ source: "camera", name: gameTrackName("Switch") }, "Kim")).toEqual({
      kind: "game",
      label: "Switch",
    });
    expect(feedOf({ source: "screen_share", name: "" }, "Kim")).toEqual({ kind: "game", label: "Kim's screen" });
    expect(feedOf({ source: "screen_share_audio", name: "" }, "Kim").kind).toBe("game");
    expect(feedOf({ source: "unknown", name: "" }, "Kim").kind).toBeUndefined();
  });

  it("does not take a capture card for the person's webcam, whichever was published first", () => {
    const kim = person("kim", [
      track("card", "camera", { name: gameTrackName("Switch") }),
      track("cam", "camera"),
      track("mic", "microphone"),
    ]);
    expect(cameraOf(kim)?.sid).toBe("cam");
    expect(microphoneOf(kim)?.sid).toBe("mic");
    expect(cameraOf(person("sam", [track("card", "camera", { name: gameTrackName("PC") })]))).toBeUndefined();
  });

  it("lists game feeds, pairing a screen share with its sound", () => {
    const feeds = gameFeeds([
      person("me", [track("my-cam", "camera"), track("my-card", "camera", { name: gameTrackName("Game") })], true),
      person("kim", [
        track("cam", "camera"),
        track("screen", "screen_share"),
        track("screen-audio", "screen_share_audio"),
        track("card", "camera", { name: gameTrackName("Game") }),
      ]),
    ]);
    expect(feeds.map((feed) => [feed.id, feed.audio?.sid, feedPickerLabel(feed)])).toEqual([
      ["my-card", undefined, "Game (yours)"],
      ["screen", "screen-audio", "Kim's screen"],
      ["card", undefined, "Game (Kim)"],
    ]);
  });
});

describe("a feed from OBS", () => {
  // As LiveKit publishes a WHIP stream: a participant of its own, named
  // after the owner, with a camera and a microphone of LiveKit's naming.
  const obs = (owner: string, ownerName: string, label: string, wanted: string[] = []): RoomPerson => ({
    identity: feedIdentity(owner, obsFeedKey(label, "a1b2c3")),
    name: ownerName,
    isLocal: false,
    speaking: false,
    tracks: [
      track(`${owner}-obs-audio`, "microphone", { name: "synthesized-microphone", wanted: wanted.includes("audio") }),
      track(`${owner}-obs`, "camera", { name: "synthesized-camera", wanted: wanted.includes("video") }),
    ],
  });
  const everyone = (wanted: string[] = []) => [
    person("me", [track("my-cam", "camera")], true),
    person("kim", [track("cam", "camera", { wanted: true }), track("mic", "microphone", { wanted: true })]),
    obs("kim", "Kim", "Factorio", wanted),
    obs("me", "Me", "Satisfactory", wanted),
  ];

  it("is not a person", () => {
    expect(peopleIn(everyone()).map((one) => one.identity)).toEqual(["me", "kim"]);
  });

  it("is a game feed with its label and its sound, of the person who started it", () => {
    const feeds = gameFeeds(everyone());
    expect(feeds.map((feed) => [feed.id, feed.audio?.sid, feedPickerLabel(feed), feed.mine, feed.isLocal])).toEqual([
      ["kim-obs", "kim-obs-audio", "Factorio (Kim)", false, false],
      ["me-obs", "me-obs-audio", "Satisfactory (yours)", true, false],
    ]);
    // Its volume is its own participant's.
    expect(feeds[0]!.publisherIdentity).toBe(feedIdentity("kim", obsFeedKey("Factorio", "a1b2c3")));
  });

  it("is not a feed before its picture is published", () => {
    const soundOnly = { ...obs("kim", "Kim", "Factorio"), tracks: [track("a", "microphone")] };
    expect(gameFeeds([person("me", [], true), soundOnly])).toEqual([]);
  });

  it("is received only while it is watched, picture and sound", () => {
    expect(subscriptionChanges(everyone(), undefined)).toEqual([]);
    expect(subscriptionChanges(everyone(), "kim-obs")).toEqual([
      { sid: "kim-obs-audio", subscribed: true },
      { sid: "kim-obs", subscribed: true },
    ]);
    expect(subscriptionChanges(everyone(["video", "audio"]), undefined).map((change) => change.subscribed)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  it("can be watched by its owner, but not heard: the game is already playing on that computer", () => {
    expect(subscriptionChanges(everyone(), "me-obs")).toEqual([{ sid: "me-obs", subscribed: true }]);
  });
});

describe("who receives what", () => {
  const room = (wanted: string[]) => [
    person("me", [track("my-screen", "screen_share", { wanted: true })], true),
    person("kim", [
      track("cam", "camera", { wanted: wanted.includes("cam") }),
      track("mic", "microphone", { wanted: wanted.includes("mic") }),
      track("card", "camera", { name: gameTrackName("Switch"), wanted: wanted.includes("card") }),
      track("screen", "screen_share", { wanted: wanted.includes("screen") }),
      track("screen-audio", "screen_share_audio", { wanted: wanted.includes("screen-audio") }),
    ]),
  ];

  it("asks for cameras and microphones and no game feed", () => {
    expect(subscriptionChanges(room([]), undefined)).toEqual([
      { sid: "cam", subscribed: true },
      { sid: "mic", subscribed: true },
    ]);
  });

  it("asks for the watched feed with its sound, and drops the one watched before", () => {
    expect(subscriptionChanges(room(["cam", "mic", "card"]), "screen")).toEqual([
      { sid: "card", subscribed: false },
      { sid: "screen", subscribed: true },
      { sid: "screen-audio", subscribed: true },
    ]);
  });

  it("changes nothing when everything is already as it should be, or when watching our own feed", () => {
    expect(subscriptionChanges(room(["cam", "mic", "card"]), "card")).toEqual([]);
    expect(subscriptionChanges(room(["cam", "mic"]), "my-screen")).toEqual([]);
  });
});

describe("publish settings", () => {
  it("records every video as one fixed-size H.264 stream", () => {
    for (const settings of [CAMERA_PUBLISH, SCREEN_PUBLISH, captureCardPublish("Switch")]) {
      expect(settings).toMatchObject({
        videoCodec: "h264",
        simulcast: false,
        backupCodec: false,
        degradationPreference: "maintain-resolution",
      });
    }
  });

  it("asks a capture card for at most 1080p and names it as a game feed", () => {
    expect(captureCardPublish(" Switch ")).toMatchObject({
      name: "game:Switch",
      capture: { width: 1920, height: 1080 },
    });
    expect(captureCardPublish("   ").name).toBe(gameTrackName("Game"));
    expect(gameLabel("x".repeat(60))).toHaveLength(40);
  });
});

describe("times", () => {
  it("formats a marker's position as a clock", () => {
    expect(formatClock(7.9)).toBe("0:07");
    expect(formatClock(754)).toBe("12:34");
    expect(formatClock(3723)).toBe("1:02:03");
    expect(formatClock(-3)).toBe("0:00");
    expect(formatClock(Number.NaN)).toBe("0:00");
  });

  it("works out how long a match has run from the session's start", () => {
    const start = matchStartMs({ startedAt: 600 }, "2026-12-01T20:00:00.000Z", 0);
    expect(start).toBe(Date.parse("2026-12-01T20:10:00.000Z"));
    expect(matchRunningSeconds(start, Date.parse("2026-12-01T20:11:05.900Z"))).toBe(65);
    // This computer's clock is behind the server's: never a negative time.
    expect(matchRunningSeconds(start, Date.parse("2026-12-01T20:09:00.000Z"))).toBe(0);
  });

  it("falls back to when the page learned of the match while the session's start is unknown", () => {
    expect(matchStartMs({ startedAt: 600 }, undefined, 5000)).toBe(5000);
    expect(matchStartMs({ startedAt: 600 }, "not a date", 5000)).toBe(5000);
  });

  it("finds the match in progress: the last one, if it has not ended", () => {
    expect(matchInProgress([])).toBeUndefined();
    expect(matchInProgress([{ id: "a", endedAt: 10 }, { id: "b" }])).toEqual({ id: "b" });
    expect(matchInProgress([{ id: "a", endedAt: 10 }, { id: "b", endedAt: 20 }])).toBeUndefined();
  });
});

describe("the Clip that! shortcut", () => {
  it("is the C key on its own", () => {
    expect(isClipShortcut({ key: "c" })).toBe(true);
    expect(isClipShortcut({ key: "C", tag: "BUTTON" })).toBe(true);
    expect(isClipShortcut({ key: "x" })).toBe(false);
    expect(isClipShortcut({ key: "c", ctrlKey: true })).toBe(false);
    expect(isClipShortcut({ key: "c", metaKey: true })).toBe(false);
    expect(isClipShortcut({ key: "c", altKey: true })).toBe(false);
    expect(isClipShortcut({ key: "c", repeat: true })).toBe(false);
  });

  it("is not captured while typing", () => {
    expect(isClipShortcut({ key: "c", tag: "INPUT", inputType: "text" })).toBe(false);
    expect(isClipShortcut({ key: "c", tag: "TEXTAREA" })).toBe(false);
    expect(isClipShortcut({ key: "c", tag: "SELECT" })).toBe(false);
    expect(isClipShortcut({ key: "c", tag: "DIV", editable: true })).toBe(false);
    // A volume slider takes no letters.
    expect(isTyping({ tag: "INPUT", inputType: "range" })).toBe(false);
  });
});

describe("error wording", () => {
  it("says what the API refused", () => {
    expect(apiErrorMessage({ _tag: "ServiceUnavailable" })).toBe(MEDIA_SERVER_OFF);
    expect(apiErrorMessage({ _tag: "NotFound" })).toMatch(/Nothing is being recorded yet/);
    expect(apiErrorMessage({ _tag: "Forbidden" })).toMatch(/not allowed/);
    expect(apiErrorMessage({ _tag: "Unauthorized" })).toMatch(/signed out/);
    expect(apiErrorMessage(new TypeError("Failed to fetch"))).toMatch(/could not be reached/);
    expect(isServiceUnavailable({ _tag: "ServiceUnavailable" })).toBe(true);
    expect(isServiceUnavailable({ _tag: "NotFound" })).toBe(false);
  });

  it("says what went wrong with a device", () => {
    expect(mediaErrorMessage({ name: "NotAllowedError" }, "camera")).toMatch(/blocked the camera.*Allow it/);
    expect(mediaErrorMessage({ name: "NotAllowedError" }, "microphone")).toMatch(/blocked the microphone/);
    expect(mediaErrorMessage({ name: "NotFoundError" }, "camera")).toMatch(/No camera was found/);
    expect(mediaErrorMessage({ name: "NotReadableError" }, "capture card")).toMatch(/Another program may be using it/);
    expect(mediaErrorMessage(new Error("boom"), "camera")).toMatch(/could not be started/);
    // Closing the browser's screen picker is not a permission problem to fix in settings.
    expect(mediaErrorMessage({ name: "NotAllowedError" }, "screen")).toBe("Screen sharing was cancelled or blocked.");
  });

  it("says why the room was left, when that needs saying", () => {
    expect(connectErrorMessage(new Error("ws"))).toMatch(/could not be reached/);
    expect(endedMessage("lost")).toMatch(/connection.*lost/);
    expect(endedMessage("removed")).toMatch(/removed/);
    expect(endedMessage("elsewhere")).toMatch(/another tab/);
    expect(endedMessage("left")).toBeUndefined();
    expect(endedMessage("closed")).toBeUndefined();
  });
});
