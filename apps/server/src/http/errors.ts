/**
 * One place that decides what a failure looks like to a client.
 *
 * - A command's or the accounts' "not found" becomes the API's `NotFound` (404).
 * - A command's `Rejected` becomes `BadRequest` (400).
 * - Anything else (the event store, the read models, the bucket, BetterAuth,
 *   a thrown exception) is logged in full on the server and answered with a
 *   bare 500. Its message never reaches the client: it can hold bucket keys,
 *   SQL or host names.
 *
 * Note that the commands' `NotFound` and the API's `NotFound` share the tag
 * `"NotFound"`, so they are told apart by class, not by tag.
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { BadRequest, Forbidden, NotFound as ApiNotFound, Unauthorized } from "effect/http-api/HttpApiError";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { InviteNotFound, LastAdmin, UserNotFound } from "../services/Auth.ts";
import { NotFound as CommandNotFound, Rejected } from "../services/Commands.ts";

/** Which of the API's errors an endpoint declares, and so may answer with. */
export type Declared = "none" | "notFound" | "change";

export type ApiFailure = ApiNotFound | BadRequest;

/**
 * The API error a failure maps to, or `undefined` when it is unexpected (a
 * 500). A failure the endpoint does not declare is unexpected too: a clip
 * delete that is `Rejected` has no documented answer, so it must not pass as
 * a 400 the client was never told about.
 */
export const toApiFailure = (failure: unknown, declared: Declared): ApiFailure | undefined => {
  if (declared === "none") return undefined;
  if (
    failure instanceof ApiNotFound ||
    failure instanceof CommandNotFound ||
    failure instanceof UserNotFound ||
    failure instanceof InviteNotFound
  ) {
    return new ApiNotFound();
  }
  if (
    declared === "change" &&
    (failure instanceof BadRequest || failure instanceof Rejected || failure instanceof LastAdmin)
  ) {
    return new BadRequest();
  }
  return undefined;
};

/** The whole body of a 500. Deliberately says nothing. */
export const internalErrorResponse = HttpServerResponse.jsonUnsafe({ _tag: "InternalServerError" }, { status: 500 });

/** Logs an unexpected failure with everything known about it, and answers 500. */
export const answerInternalError = (where: string, cause: Cause.Cause<unknown>) =>
  Effect.logError(`${where} failed unexpectedly`, cause).pipe(Effect.as(internalErrorResponse));

type FailureOf<D extends Declared> = D extends "none" ? never : D extends "notFound" ? ApiNotFound : ApiFailure;

/**
 * Wraps a handler: declared failures are mapped (see above), everything else,
 * including defects, is answered with a 500.
 */
export const answering =
  <D extends Declared>(where: string, declared: D) =>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A | HttpServerResponse.HttpServerResponse, FailureOf<D>, R> =>
    Effect.exit(effect).pipe(
      Effect.flatMap(
        (exit): Effect.Effect<A | HttpServerResponse.HttpServerResponse, FailureOf<D>> => {
          if (Exit.isSuccess(exit)) return Effect.succeed(exit.value);
          const mapped = toApiFailure(Cause.squash(exit.cause), declared);
          return mapped === undefined
            ? answerInternalError(where, exit.cause)
            : Effect.fail(mapped as FailureOf<D>);
        },
      ),
    );

/**
 * A 400 for an endpoint whose contract does not declare `BadRequest`, sent
 * as a plain response with the same status and body the declared error has.
 */
export const badRequestResponse = HttpServerRespondable.toResponse(new BadRequest());

export { ApiNotFound, BadRequest, Forbidden, Unauthorized };
