/**
 * The handlers of the Smash pages' API (`packages/modules/smash/src/api.ts`).
 * Thin: they read with `SmashReads`, write with `Detection` and
 * `PlayerCommands`, and the module's plain functions do the thinking.
 */
import { CurrentUser, newId } from "@smash-clips/core";
import { SMASH_MODULE_ID, SmashHttpApi, correctionFields, tidyName } from "@smash-clips/module-smash";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import { answering, ApiNotFound, BadRequest } from "../http/errors.ts";
import { PlayerCommands } from "../services/Commands.ts";
import { Detection } from "../services/Detection.ts";
import { ReadModels } from "../services/ReadModels.ts";
import { SmashReads } from "./reads.ts";

const orNotFound = <A>(value: A | undefined): Effect.Effect<A, ApiNotFound> =>
  value === undefined ? Effect.fail(new ApiNotFound()) : Effect.succeed(value);

export const SmashLive = HttpApiBuilder.group(SmashHttpApi, "smash", (handlers) =>
  Effect.gen(function* () {
    const reads = yield* SmashReads;
    const detection = yield* Detection;
    const readModels = yield* ReadModels;

    return handlers
      .handle("matches", ({ params }) =>
        reads.sessionMatches(params.sessionId).pipe(Effect.flatMap(orNotFound), answering("smash.matches", "notFound")),
      )
      .handle("correct", ({ params, payload }) =>
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          const match = yield* reads.match(params.matchId).pipe(Effect.flatMap(orNotFound));
          // Checked against the match as it is shown now: the ports it has, its times.
          const checked = correctionFields(payload, match);
          if (!checked.ok) return yield* Effect.fail(new BadRequest());
          yield* detection.correct(match.id, { userId: user.id, fields: checked.fields });
          // The answer is the match as the read side now shows it, stats and all.
          yield* readModels.caughtUp;
          return yield* reads.match(match.id).pipe(Effect.flatMap(orNotFound));
        }).pipe(answering("smash.correct", "change")),
      )
      .handle("stats", () => reads.stats.pipe(answering("smash.stats", "none")))
      .handle("people", () => reads.people.pipe(answering("smash.people", "none")));
  }),
);

export const SmashAdminLive = HttpApiBuilder.group(SmashHttpApi, "smashAdmin", (handlers) =>
  Effect.gen(function* () {
    const reads = yield* SmashReads;
    const players = yield* PlayerCommands;
    const readModels = yield* ReadModels;

    const person = (playerId: string) =>
      reads.people.pipe(Effect.map((people) => people.find((each) => each.id === playerId)), Effect.flatMap(orNotFound));

    return handlers
      .handle("unknownNames", () => reads.unknownNames.pipe(answering("smash.unknownNames", "none")))
      .handle("addNickname", ({ params, payload }) =>
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          const name = tidyName(payload.name);
          if (name === "") return yield* Effect.fail(new BadRequest());
          yield* players.linkOnlineName(params.playerId, { name, moduleId: SMASH_MODULE_ID }, { cause: { _tag: "User", userId: user.id } });
          yield* readModels.caughtUp;
          return yield* person(params.playerId);
        }).pipe(answering("smash.addNickname", "change")),
      )
      .handle("addGuest", ({ payload }) =>
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          const cause = { cause: { _tag: "User" as const, userId: user.id } };
          const displayName = tidyName(payload.displayName);
          const nickname = payload.nickname === undefined ? undefined : tidyName(payload.nickname);
          if (displayName === "" || nickname === "") return yield* Effect.fail(new BadRequest());
          const playerId = newId();
          yield* players.register({ playerId, displayName }, cause);
          if (nickname !== undefined) yield* players.linkOnlineName(playerId, { name: nickname, moduleId: SMASH_MODULE_ID }, cause);
          yield* readModels.caughtUp;
          // Built from the request, so the answer does not depend on the read side having caught up.
          return { id: playerId, displayName, hasAccount: false, nicknames: nickname === undefined ? [] : [nickname] };
        }).pipe(answering("smash.addGuest", "change")),
      );
  }),
);

/** The Smash API's routes with their handlers. Needs the two access checks, as the core's API does. */
export const SmashApiRoutes = HttpApiBuilder.layer(SmashHttpApi).pipe(Layer.provide([SmashLive, SmashAdminLive]));
