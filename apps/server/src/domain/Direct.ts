/**
 * The command services, run directly on the event store (see `execute.ts`).
 * Tests and small tools use these; production puts the same logic behind
 * cluster entities.
 *
 * Each method only shapes its input into a command. The rules are in
 * `session.ts`, `clip.ts`, `player.ts` and `match.ts`.
 */
import { newId, type Id } from "@smash-clips/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  ClipCommands,
  MatchCommands,
  PlayerCommands,
  Rejected,
  SessionCommands,
  type CommandContext,
  type CommandError,
} from "../services/Commands.ts";
import { EventStore, type EventStoreError, type EventStoreShape } from "../services/EventStore.ts";
import { clipLogic } from "./clip.ts";
import type { Logic } from "./decision.ts";
import { execute, type StreamKindWithLogic } from "./execute.ts";
import { matchLogic } from "./match.ts";
import { playerLogic } from "./player.ts";
import { sessionLogic } from "./session.ts";

/**
 * The commands that create a thing cannot fail with `NotFound` in their
 * contract, and their logic never answers it. Should it ever, the caller
 * gets a rejection instead of an error it was promised it would not see.
 */
const neverNotFound = <A>(effect: Effect.Effect<A, CommandError>): Effect.Effect<A, Rejected | EventStoreError> =>
  Effect.catchTag(effect, "NotFound", (error) => Effect.fail(new Rejected({ reason: `the ${error.kind} does not exist` })));

/** `execute`, fixed to one store and one kind of stream. */
const runOn =
  (store: EventStoreShape, kind: StreamKindWithLogic) =>
  <State, Command>(id: Id, logic: Logic<State, Command>, command: Command, context: CommandContext) =>
    execute(store, kind, id, logic, command, context);

export const SessionCommandsDirect: Layer.Layer<SessionCommands, never, EventStore> = Layer.effect(
  SessionCommands,
  Effect.gen(function* () {
    const store = yield* EventStore;
    const run = runOn(store, "session");
    return {
      start: (input, context) =>
        run(input.sessionId, sessionLogic, { type: "start", ...input }, context).pipe(Effect.asVoid, neverNotFound),
      publishFeed: (sessionId, input, context) =>
        // The time is read here so that the rules stay free of the clock.
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            run(sessionId, sessionLogic, { type: "publishFeed", ...input, publishedAt: new Date(now) }, context),
          ),
          Effect.asVoid,
        ),
      recordTrack: (sessionId, input, context) =>
        run(sessionId, sessionLogic, { type: "recordTrack", ...input }, context).pipe(Effect.asVoid),
      addMarker: (sessionId, input, context) =>
        // A fresh id every call; on a retry the stored marker's id is returned instead.
        run(sessionId, sessionLogic, { type: "addMarker", markerId: newId(), ...input }, context).pipe(
          Effect.flatMap((events) => {
            const added = events.find((event) => event.type === "MarkerAdded");
            return added?.type === "MarkerAdded"
              ? Effect.succeed(added.payload.markerId)
              : Effect.fail(new Rejected({ reason: "the idempotency key was already used by a different command" }));
          }),
        ),
      end: (sessionId, input, context) => run(sessionId, sessionLogic, { type: "end", ...input }, context).pipe(Effect.asVoid),
      assemble: (sessionId, input, context) =>
        run(sessionId, sessionLogic, { type: "assemble", ...input }, context).pipe(Effect.asVoid),
      reassemble: (sessionId, input, context) =>
        run(sessionId, sessionLogic, { type: "reassemble", ...input }, context).pipe(Effect.asVoid),
      rename: (sessionId, input, context) =>
        run(sessionId, sessionLogic, { type: "rename", ...input }, context).pipe(Effect.asVoid),
      delete: (sessionId, context) => run(sessionId, sessionLogic, { type: "delete" }, context).pipe(Effect.asVoid),
    };
  }),
);

export const ClipCommandsDirect: Layer.Layer<ClipCommands, never, EventStore> = Layer.effect(
  ClipCommands,
  Effect.gen(function* () {
    const store = yield* EventStore;
    const run = runOn(store, "clip");
    return {
      request: (input, context) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            run(input.clipId, clipLogic, { type: "request", ...input, requestedAt: new Date(now) }, context),
          ),
          Effect.asVoid,
          neverNotFound,
        ),
      complete: (clipId, input, context) => run(clipId, clipLogic, { type: "complete", ...input }, context).pipe(Effect.asVoid),
      fail: (clipId, input, context) => run(clipId, clipLogic, { type: "fail", ...input }, context).pipe(Effect.asVoid),
      rename: (clipId, input, context) => run(clipId, clipLogic, { type: "rename", ...input }, context).pipe(Effect.asVoid),
      setVisibility: (clipId, input, context) =>
        run(clipId, clipLogic, { type: "setVisibility", ...input }, context).pipe(Effect.asVoid),
      delete: (clipId, context) => run(clipId, clipLogic, { type: "delete" }, context).pipe(Effect.asVoid),
    };
  }),
);

export const PlayerCommandsDirect: Layer.Layer<PlayerCommands, never, EventStore> = Layer.effect(
  PlayerCommands,
  Effect.gen(function* () {
    const store = yield* EventStore;
    const run = runOn(store, "player");
    return {
      register: (input, context) =>
        run(input.playerId, playerLogic, { type: "register", ...input }, context).pipe(Effect.asVoid, neverNotFound),
      linkOnlineName: (playerId, input, context) =>
        run(playerId, playerLogic, { type: "linkOnlineName", ...input }, context).pipe(Effect.asVoid),
      merge: (playerId, input, context) => run(playerId, playerLogic, { type: "merge", ...input }, context).pipe(Effect.asVoid),
    };
  }),
);

export const MatchCommandsDirect: Layer.Layer<MatchCommands, never, EventStore> = Layer.effect(
  MatchCommands,
  Effect.gen(function* () {
    const store = yield* EventStore;
    const run = runOn(store, "match");
    return {
      start: (input, context) =>
        run(input.matchId, matchLogic, { type: "start", ...input }, context).pipe(Effect.asVoid, neverNotFound),
      end: (matchId, input, context) => run(matchId, matchLogic, { type: "end", ...input }, context).pipe(Effect.asVoid),
      recordCut: (matchId, input, context) =>
        run(matchId, matchLogic, { type: "recordCut", matchId, ...input }, context).pipe(Effect.asVoid),
    };
  }),
);
