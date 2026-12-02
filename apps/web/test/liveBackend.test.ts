import { type LiveJoin, RELAY_PROTOCOL_VERSION } from "@smash-clips/core";
import { describe, expect, it } from "vitest";
import { PageOutOfDate, roomFor } from "../src/features/live/backend.ts";
import { connectErrorMessage } from "../src/features/live/errors.ts";
import { CAMERA_PUBLISH } from "../src/features/live/publish.ts";
import { cameraLayers, FULL_LAYER, layerForWidth, SMALL_LAYER } from "../src/features/live/relay/layers.ts";
import { SignalError } from "../src/features/live/relay/signal.ts";
import type { LiveRoom } from "../src/features/live/room.ts";

describe("choosing the backend from the join answer", () => {
  const livekitRoom = { name: "livekit" } as unknown as LiveRoom;
  const relayRoom = { name: "relay" } as unknown as LiveRoom;
  /** Which backend's code was asked for. */
  const loading = () => {
    const loaded: string[] = [];
    return {
      loaded,
      backends: {
        livekit: async () => (loaded.push("livekit"), livekitRoom),
        relay: async () => (loaded.push("relay"), relayRoom),
      },
    };
  };
  const relayJoin: LiveJoin = {
    backend: "relay",
    version: RELAY_PROTOCOL_VERSION,
    url: "wss://relay.example/v1/signal",
    token: "page-token",
    room: "5f0c1c5e-0000-4000-8000-000000000001",
    expiresInSeconds: 120,
  };

  it.each<[string, LiveJoin]>([
    ["an answer from before there was a choice", { url: "wss://media.example", token: "t", room: "night" }],
    ["an answer that says livekit", { backend: "livekit", url: "wss://media.example", token: "t", room: "night" }],
  ])("uses LiveKit for %s, and loads nothing of the relay's", async (_name, join) => {
    const { loaded, backends } = loading();
    expect(await roomFor(join, backends)).toBe(livekitRoom);
    expect(loaded).toEqual(["livekit"]);
  });

  it("uses the relay when the answer says so, and loads nothing of LiveKit's", async () => {
    const { loaded, backends } = loading();
    expect(await roomFor(relayJoin, backends)).toBe(relayRoom);
    expect(loaded).toEqual(["relay"]);
  });

  it("refuses a relay protocol this page was not built for, before loading anything", async () => {
    const { loaded, backends } = loading();
    const newer = { ...relayJoin, version: RELAY_PROTOCOL_VERSION + 1 };
    await expect(roomFor(newer, backends)).rejects.toBeInstanceOf(PageOutOfDate);
    expect(loaded).toEqual([]);
  });

  it("tells the person to reload for a version mismatch, whoever noticed it", () => {
    const reload = /Reload the page/;
    expect(connectErrorMessage(new PageOutOfDate())).toMatch(reload);
    expect(connectErrorMessage(new SignalError("version", "the relay speaks version 2"))).toMatch(reload);
    expect(connectErrorMessage(new SignalError("unauthorized", "bad token"))).toMatch(/could not be reached/);
    expect(connectErrorMessage(new Error("websocket closed"))).toMatch(/could not be reached/);
  });
});

describe("a webcam's sizes on the relay", () => {
  it("sends a quarter-size copy and the full picture at the page's own bitrate", () => {
    expect(cameraLayers(CAMERA_PUBLISH)).toEqual([
      { rid: "q", scaleResolutionDownBy: 4, maxBitrate: 200_000, maxFramerate: 30 },
      { rid: "f", scaleResolutionDownBy: 1, maxBitrate: 1_700_000, maxFramerate: 30 },
    ]);
  });

  it.each([
    [undefined, SMALL_LAYER],
    // A 180-pixel tile, also on a screen with two device pixels to one.
    [180, SMALL_LAYER],
    [360, SMALL_LAYER],
    [384, SMALL_LAYER],
    [385, FULL_LAYER],
    [1280, FULL_LAYER],
  ])("for a picture drawn %s pixels wide asks for layer %s", (width, layer) => {
    expect(layerForWidth(width, 1280)).toBe(layer);
  });
});
