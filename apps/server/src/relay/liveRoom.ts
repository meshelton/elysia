/**
 * The live room on the relay (`services/LiveRoom.ts`): the contract's "API
 * duties" for the room page and the companion.
 *
 * - The relay opens only rooms the API tells it to, and forgets them when it
 *   restarts, so the room is opened (`PUT`, harmless when it is open) every
 *   time a way in is handed out: joining, a feed for OBS, and the
 *   companion's status poll during a night.
 * - A person's way in is a page token (publish every source, watch); a
 *   feed's is a WHIP token that says whose it is, what it is called and a
 *   feed id the API draws. The same feed id goes into the companion's feed
 *   token, which is how the feed is found again to be stopped.
 * - Stopping the night asks the relay to close the room. The answer comes
 *   later, as the `room-closed` callback; `RoomWorkflows.ts` asks again
 *   until it has come.
 */
import {
  ALL_RELAY_SOURCES,
  newId,
  RELAY_PAGE_TOKEN_SECONDS,
  RELAY_PROTOCOL_VERSION,
  relayPeerId,
  relaySignalUrl,
  relayWhipUrl,
} from "@smash-clips/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { LiveRoom, type LiveRoomShape } from "../services/LiveRoom.ts";
import { ReadModels } from "../services/ReadModels.ts";
import { Relay, RelayUnavailable } from "../services/Relay.ts";
import { RelayNights } from "../services/RelayNights.ts";
import { CLOCK_OFFSET_FRESH_MS, clockOffsetFrom, relayRoomToJoin } from "./night.ts";

export const LiveRoomOverRelay: Layer.Layer<LiveRoom, never, Relay | ReadModels | RelayNights> = Layer.effect(
  LiveRoom,
  Effect.gen(function* () {
    const relay = yield* Relay;
    const readModels = yield* ReadModels;
    const nights = yield* RelayNights;

    // How far the relay's clock is ahead of ours, as last measured, and when (on our clock).
    let clock: { readonly offsetMs: number; readonly measuredAtMs: number } | undefined;

    /** The relay's health, with its clock compared to ours on the way. */
    const health = Effect.gen(function* () {
      const sentAtMs = yield* Clock.currentTimeMillis;
      const answer = yield* relay.health;
      const answeredAtMs = yield* Clock.currentTimeMillis;
      const offsetMs = clockOffsetFrom({ sentAtMs, answeredAtMs, relayNowMs: answer.nowMs });
      if (offsetMs !== undefined) {
        if (Math.abs(offsetMs - (clock?.offsetMs ?? 0)) >= 1000) {
          yield* Effect.logWarning(`the relay's clock is ${offsetMs} ms ahead of this server's; markers and matches are placed with the relay's`);
        }
        clock = { offsetMs, measuredAtMs: answeredAtMs };
      }
      return answer;
    });

    // A relay that speaks another protocol version is no use to this API.
    const available = health.pipe(
      Effect.map((answer) => answer.version === RELAY_PROTOCOL_VERSION),
      Effect.catchTag("RelayUnavailable", () => Effect.succeed(false)),
    );

    // The last measurement while it is fresh; else a new one; else the last one however old, or our own clock.
    const mediaNow = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (clock === undefined || now - clock.measuredAtMs > CLOCK_OFFSET_FRESH_MS) {
        yield* health.pipe(Effect.catchTag("RelayUnavailable", () => Effect.void));
      }
      return (yield* Clock.currentTimeMillis) + (clock?.offsetMs ?? 0);
    });

    const shape: LiveRoomShape = {
      backend: "relay",
      mediaNow,
      available,
      joinable: available,
      roomForTonight: Effect.gen(function* () {
        // Oldest first, so the newest is last.
        const recording = (yield* readModels.listSessionsWithStatus("recording")).at(-1)?.id;
        // The relay's rooms only matter when no night is being recorded.
        const open = recording === undefined ? (yield* relay.rooms).rooms : [];
        const rooms = yield* Effect.forEach(open, (state) =>
          readModels
            .getSession(state.room)
            .pipe(Effect.map((session) => ({ room: state.room, state: state.state, status: session?.status }))),
        );
        // The room's name becomes the session's id when someone first publishes.
        const room = relayRoomToJoin({ recording, rooms }) ?? newId();
        const opened = yield* relay.openRoom(room);
        // Only a room whose night is being closed this moment can be refused here.
        if (opened === "finished") return yield* new RelayUnavailable({ message: "tonight's room is closing" });
        return room;
      }),
      join: ({ room, user }) =>
        Effect.map(
          // Everything a member may do: publish any source, and watch.
          relay.pageToken({ room, userId: user.id, name: user.name, publish: ALL_RELAY_SOURCES, watch: true }),
          (token) => ({
            backend: "relay" as const,
            version: RELAY_PROTOCOL_VERSION,
            url: relaySignalUrl(relay.publicUrl),
            token,
            room,
            expiresInSeconds: RELAY_PAGE_TOKEN_SECONDS,
          }),
        ),
      makeFeed: (input) =>
        Effect.gen(function* () {
          // OBS is refused (404) in a room that is not open, so open it first.
          if ((yield* relay.openRoom(input.room)) === "finished") return undefined;
          const feedId = newId();
          const streamKey = yield* relay.whipToken({
            room: input.room,
            userId: input.userId,
            name: input.userName,
            feedId,
            label: input.label,
          });
          return { whipUrl: relayWhipUrl(relay.publicUrl), streamKey, handle: { feedId } };
        }),
      // Removing the feed's peer ends its tracks, and the relay refuses the
      // feed's id from then on. A token from LiveKit's time names no feed id.
      stopFeed: (feed) =>
        feed.feedId === undefined
          ? Effect.void
          : relay.removePeer(feed.room, relayPeerId({ userId: feed.userId, feedId: feed.feedId })),
      nightIsOn: (room, recording) =>
        relay.openRoom(room).pipe(
          Effect.map((opened) => opened !== "finished"),
          // The session is the record of a night being recorded; the relay
          // being away for a moment does not end it.
          Effect.catchTag("RelayUnavailable", (error) => (recording ? Effect.succeed(true) : Effect.fail(error))),
        ),
      endNight: (room) =>
        // The close is seen through by a durable run (and by the trigger on
        // `SessionEnded`, should this process die right here), whether or
        // not the relay answers now.
        Effect.as(nights.roomClosing(room), "finishing" as const),
    };
    return shape;
  }),
);
