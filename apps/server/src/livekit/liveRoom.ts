/**
 * The live room on LiveKit (`services/LiveRoom.ts`): exactly what the room's
 * handlers did with the `LiveKit` service before the relay was a choice,
 * call for call and in the same order.
 */
import { feedIdentity, newId, obsFeedKey, type Id } from "@smash-clips/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { LiveKit, LiveKitUnavailable } from "../services/LiveKit.ts";
import { LiveRoom, type LiveRoomShape } from "../services/LiveRoom.ts";
import { ReadModels } from "../services/ReadModels.ts";
import { roomToJoin, sessionIdOfRoom } from "./room.ts";

export const LiveRoomOverLiveKit: Layer.Layer<LiveRoom, never, LiveKit | ReadModels> = Layer.effect(
  LiveRoom,
  Effect.gen(function* () {
    const livekit = yield* LiveKit;
    const readModels = yield* ReadModels;

    const shape: LiveRoomShape = {
      backend: "livekit",
      mediaNow: Clock.currentTimeMillis,
      available: livekit.available,
      joinable: livekit.publicUrl === undefined ? Effect.succeed(false) : livekit.available,
      roomForTonight: Effect.gen(function* () {
        const open = yield* livekit.listRooms;
        const rooms = yield* Effect.forEach(open, (room) => {
          const sessionId = sessionIdOfRoom(room);
          // A room we did not name is not one of ours; leave it out.
          if (sessionId === undefined) return Effect.succeed([]);
          return readModels.getSession(sessionId).pipe(Effect.map((session) => [{ room: sessionId, status: session?.status }]));
        });
        const existing = roomToJoin(rooms.flat());
        if (existing !== undefined) return existing as Id;
        // The room's name becomes the session's id when someone first publishes.
        const room = newId();
        yield* livekit.createRoom(room);
        return room;
      }),
      join: ({ room, user }) =>
        Effect.gen(function* () {
          const url = livekit.publicUrl;
          if (url === undefined) return yield* new LiveKitUnavailable({ message: "the media server is off" });
          // The identity is the user's id: recordings are filed under it, and
          // a feed's owner is read back from it.
          const token = yield* livekit.tokenFor({ identity: user.id, name: user.name, room });
          return { url, token, room };
        }),
      makeFeed: (input) =>
        Effect.gen(function* () {
          // Normally the room is there and this changes nothing. Should it
          // have closed since the link was made, it must come back as a room
          // that records: an ingress alone would have LiveKit open a plain
          // one, and the feed would look fine and be recorded nowhere.
          yield* livekit.createRoom(input.room);
          const identity = feedIdentity(input.userId, obsFeedKey(input.label, input.nonce));
          const ingress = yield* livekit.createFeedIngress({
            room: input.room,
            identity,
            name: input.userName,
            label: input.label,
          });
          return { whipUrl: ingress.whipUrl, streamKey: ingress.streamKey, handle: { ingressId: ingress.ingressId } };
        }),
      // Deleting the ingress also takes its participant out of the room,
      // which ends the feed's recordings like any other track's. A token
      // from the relay's time names no ingress: there is nothing to delete.
      stopFeed: (feed) => (feed.ingressId === undefined ? Effect.void : livekit.deleteIngress(feed.ingressId)),
      nightIsOn: (room, recording) =>
        // Nobody has published yet, so LiveKit is the only record of the night.
        recording ? Effect.succeed(true) : Effect.map(livekit.listRooms, (rooms) => rooms.includes(room)),
      endNight: (room) =>
        Effect.gen(function* () {
          // No more streaming in from OBS. Left behind, an ingress would let OBS
          // reconnect into a room LiveKit makes afresh, which records nothing.
          yield* livekit.deleteIngresses(room).pipe(Effect.catchTag("LiveKitUnavailable", () => Effect.void));
          // Closing the room disconnects everyone and finishes every recording.
          // Each sends an `egress_ended` webhook, and the last of them starts
          // assembly (`sessionWebhooks.ts`).
          return yield* livekit.deleteRoom(room).pipe(
            Effect.as("finishing" as const),
            Effect.catchTag("LiveKitUnavailable", () => Effect.succeed("gone" as const)),
          );
        }),
    };
    return shape;
  }),
);
