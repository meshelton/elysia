/**
 * The two access checks of the API, on top of BetterAuth's session cookie.
 *
 * | Who                | `Authenticated` | `AdminOnly` |
 * | ------------------ | --------------- | ----------- |
 * | nobody signed in   | 401             | 401         |
 * | guest              | 403             | 403         |
 * | member             | allowed         | 403         |
 * | admin              | allowed         | allowed     |
 */
import { AdminOnly, Authenticated, CurrentUser, type User } from "@smash-clips/core";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { Forbidden, Unauthorized } from "effect/http-api/HttpApiError";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import type { HttpServerResponse } from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { Auth } from "../services/Auth.ts";
import { answerInternalError } from "./errors.ts";

export type Access = "member" | "admin";

/** Why a user may not pass, or `undefined` when they may. */
export const refusal = (user: User | undefined, access: Access): Unauthorized | Forbidden | undefined => {
  if (user === undefined) return new Unauthorized();
  // A guest only ever joins one live room; the archive is not theirs to read.
  if (user.role === "guest") return new Forbidden();
  if (access === "admin" && user.role !== "admin") return new Forbidden();
  return undefined;
};

const guard = (access: Access) =>
  Effect.gen(function* () {
    const auth = yield* Auth;
    return <E, R>(httpEffect: Effect.Effect<HttpServerResponse, E, R>) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest;
        // BetterAuth reads its session cookie from web `Headers`.
        const user = yield* Effect.result(auth.userFromHeaders(new Headers(request.headers)));
        // If the accounts themselves fail we cannot tell who is asking. Answer
        // 500 rather than guess, and keep the reason on the server.
        if (Result.isFailure(user)) {
          return yield* answerInternalError("reading the signed-in user", Cause.fail(user.failure));
        }
        const refused = refusal(user.success, access);
        if (refused !== undefined || user.success === undefined) return yield* Effect.fail(refused ?? new Unauthorized());
        return yield* Effect.provideService(httpEffect, CurrentUser, user.success);
      });
  });

export const AuthenticatedLive: Layer.Layer<Authenticated, never, Auth> = Layer.effect(Authenticated, guard("member"));

export const AdminOnlyLive: Layer.Layer<AdminOnly, never, Auth> = Layer.effect(AdminOnly, guard("admin"));
