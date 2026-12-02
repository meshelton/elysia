/**
 * Looking at the relay for ourselves (`packages/core/src/relay.ts`, "When
 * the API looks for itself"): when the API starts, and when the relay says
 * it has started.
 *
 * The relay forgets its rooms when it restarts, and callbacks sent while the
 * API was away may be lost with it. So for every night being recorded the
 * room is opened again (`PUT`, whose answer is the room as it is), and the
 * relay's other rooms are looked at too. What differs from what should be is
 * put right by the two waits of `RoomWorkflows.ts`; the decision is
 * `afterLookingAtRelay` in `night.ts`.
 *
 * A night's earlier tracks need nothing done: the log has no event for a
 * feed that stopped, and their media is in the bucket for the close.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { ReadModels, type ReadModelError } from "../services/ReadModels.ts";
import { Relay, type RelayUnavailable } from "../services/Relay.ts";
import type { RelayNightsShape } from "../services/RelayNights.ts";
import { afterLookingAtRelay } from "./night.ts";

export const reconcileRelay = (
  nights: Pick<RelayNightsShape, "roomEmptied" | "roomClosing">,
): Effect.Effect<void, RelayUnavailable | ReadModelError, Relay | ReadModels> =>
  Effect.gen(function* () {
    const relay = yield* Relay;
    const readModels = yield* ReadModels;
    yield* readModels.caughtUp;
    const recording = yield* readModels.listSessionsWithStatus("recording");
    const opened = yield* Effect.forEach(recording, (session) =>
      Effect.map(relay.openRoom(session.id), (state) => ({ room: session.id, state })),
    );
    const rooms = yield* Effect.forEach((yield* relay.rooms).rooms, (state) =>
      Effect.map(readModels.getSession(state.room), (session) => ({ state, status: session?.status })),
    );
    const actions = afterLookingAtRelay({ nights: opened, rooms });
    // One name for every wait this look starts. A later look is a later
    // moment, and a wait of its own: the room may have filled and emptied
    // in between without the API hearing of it.
    const since = `looked:${yield* Clock.currentTimeMillis}`;
    yield* Effect.forEach(
      actions,
      (action) => (action._tag === "Close" ? nights.roomClosing(action.room) : nights.roomEmptied(action.room, since)),
      { discard: true },
    );
    yield* Effect.logInfo(
      `looked at the relay: ${recording.length} nights being recorded, ${rooms.length} rooms open there, ${actions.length} to follow up`,
    );
  });
