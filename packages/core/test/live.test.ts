import { describe, expect, it } from "vitest";
import { feedIdentity, ownerOfIdentity } from "../src/companion.ts";
import { feedOfTrack, gameTrackName, obsFeedKey, obsFeedLabel } from "../src/live.ts";

describe("the label inside a feed's identity", () => {
  it("round-trips, whatever the label is made of", () => {
    for (const label of ["Factorio", "Factorio: Space Age", "Smash / Switch #2", "ゼルダ 🎮", "a.b:c", "x".repeat(100)]) {
      const identity = feedIdentity("u-sam", obsFeedKey(label, "a1b2c3"));
      expect(obsFeedLabel(identity), label).toBe(label);
      // The owner is still read back, and the key is safe in a path.
      expect(ownerOfIdentity(identity)).toBe("u-sam");
      expect(obsFeedKey(label, "a1b2c3")).toMatch(/^[A-Za-z0-9._-]+$/);
    }
  });

  it("keeps two feeds with one label apart by their nonce", () => {
    expect(obsFeedKey("Factorio", "a1")).not.toBe(obsFeedKey("Factorio", "b2"));
  });

  it("is undefined for a person, and for a feed identity that carries none", () => {
    expect(obsFeedLabel("u-sam")).toBeUndefined();
    expect(obsFeedLabel("feed:u-sam:key")).toBeUndefined();
    expect(obsFeedLabel("feed:u-sam:a1.")).toBeUndefined();
    expect(obsFeedLabel("feed:u-sam:a1.!!!")).toBeUndefined();
    // Bytes that are not text.
    expect(obsFeedLabel("feed:u-sam:a1._w")).toBeUndefined();
  });
});

describe("what a published track is", () => {
  it("is a person's camera, microphone, capture card or screen, as before", () => {
    expect(feedOfTrack("u-sam", { source: "camera" }, "Sam")).toEqual({ kind: "camera", label: "Sam" });
    expect(feedOfTrack("u-sam", { source: "microphone" }, "Sam")).toEqual({ kind: "mic", label: "Sam" });
    expect(feedOfTrack("u-sam", { source: "camera", name: gameTrackName("Switch") }, "Sam")).toEqual({
      kind: "game",
      label: "Switch",
    });
    expect(feedOfTrack("u-sam", { source: "screen_share_audio" }, "Sam")).toEqual({
      kind: "game",
      label: "Sam's screen audio",
    });
    expect(feedOfTrack("u-sam", { source: "unknown" }, "Sam")).toBeUndefined();
  });

  const obs = feedIdentity("u-sam", obsFeedKey("Factorio", "a1b2c3"));

  it("is the game and its sound for a feed from OBS, as LiveKit really publishes one", () => {
    expect(feedOfTrack(obs, { source: "camera", name: "synthesized-camera", mimeType: "video/H264" }, "Sam")).toEqual({
      kind: "game",
      label: "Factorio",
    });
    expect(
      feedOfTrack(obs, { source: "microphone", name: "synthesized-microphone", mimeType: "audio/opus" }, "Sam"),
    ).toEqual({ kind: "game", label: "Factorio audio" });
  });

  it("goes by picture or sound for a feed from OBS: MIME type first, then source", () => {
    // The room page knows a track's source but not its MIME type.
    expect(feedOfTrack(obs, { source: "CAMERA" }, "Sam")?.label).toBe("Factorio");
    expect(feedOfTrack(obs, { source: "microphone" }, "Sam")?.label).toBe("Factorio audio");
    expect(feedOfTrack(obs, { source: "screen_share", name: gameTrackName("Other") }, "Sam")?.label).toBe("Factorio");
    expect(feedOfTrack(obs, { source: "screen_share_audio" }, "Sam")?.label).toBe("Factorio audio");
    expect(feedOfTrack(obs, { source: "unknown", mimeType: "video/VP8" }, "Sam")?.label).toBe("Factorio");
    expect(feedOfTrack(obs, { source: "unknown", mimeType: "audio/opus" }, "Sam")?.label).toBe("Factorio audio");
    expect(feedOfTrack(obs, { source: "unknown" }, "Sam")).toBeUndefined();
  });

  it("calls a feed whose identity carries no label by a default", () => {
    expect(feedOfTrack("feed:u-sam:key", { source: "camera" }, "Sam")).toEqual({ kind: "game", label: "Game" });
  });
});
