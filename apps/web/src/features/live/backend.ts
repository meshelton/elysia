/**
 * Which room to make: LiveKit's or the relay's.
 *
 * The API decides (`LIVE_BACKEND`, D40) and says so in its answer to
 * `POST /api/live/join`; the page finds out there and nowhere earlier. Each
 * backend's code and library are loaded only then, so a page in a LiveKit
 * room never downloads mediasoup-client, nor the other way round.
 */
import { liveBackendOf, type LiveJoin, RELAY_PROTOCOL_VERSION } from "@smash-clips/core";
import type { LiveRoom } from "./room.ts";

/** How to make each backend's room. One of them is called, once, per join. */
export interface RoomBackends {
  readonly livekit: () => Promise<LiveRoom>;
  readonly relay: () => Promise<LiveRoom>;
}

/**
 * The API speaks a relay protocol this page was not built for. The page
 * and the API are released together, so this means the page was loaded
 * before a release and needs loading again.
 */
export class PageOutOfDate extends Error {
  override readonly name = "PageOutOfDate";
  constructor() {
    super("the live room needs a newer page");
  }
}

/** The room for a join answer, not yet connected. Anything that does not say `relay` is LiveKit. */
export const roomFor = (join: LiveJoin, backends: RoomBackends): Promise<LiveRoom> => {
  if (liveBackendOf(join) !== "relay") return backends.livekit();
  if ("version" in join && join.version !== RELAY_PROTOCOL_VERSION) return Promise.reject(new PageOutOfDate());
  return backends.relay();
};

export const browserBackends: RoomBackends = {
  livekit: async () => (await import("./livekitRoom.ts")).createLiveKitRoom(),
  relay: async () => (await import("./relay/index.ts")).createBrowserRelayRoom(),
};
