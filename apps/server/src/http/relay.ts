/**
 * The route the relay posts its callbacks to, `POST /api/webhooks/relay`
 * (`packages/core/src/relay.ts`, "The relay's callbacks to the API").
 *
 * It is not behind sign-in: the signature over the raw body is the check, so
 * the body is read as text and nothing in it is parsed before it is
 * verified. What each answer tells the relay (`relayCallbackOutcome`):
 *
 * - 200: acknowledged, never sent again. Also for a callback seen before, an
 *   event this API does not know, and a room it has no session for.
 * - 400, 422: this API will never be able to read it. Dropped by the relay;
 *   logged loudly here.
 * - 401: no valid signature. Nothing in the body was acted on. The relay
 *   keeps the callback: the two secrets differ and someone has to fix that.
 * - 500, 503: our own storage failed, or the relay could not be asked what
 *   reconciliation needs. The relay sends the callback again, and the
 *   idempotency keys make that safe.
 */
import { RELAY_CALLBACK_PATH, RELAY_SIGNATURE_HEADER } from "@smash-clips/core";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Semaphore from "effect/Semaphore";
import { handleRelayCallback, readRelayCallback } from "../relay/callbacks.ts";
import { Relay } from "../services/Relay.ts";
import { answerInternalError } from "./errors.ts";

export const relayCallback = (request: HttpServerRequest) =>
  Effect.gen(function* () {
    const relay = yield* Relay;
    const body = yield* request.text;
    // The path and query exactly as sent: they are part of what is signed.
    const verified = yield* relay.verifyCallback({
      path: request.url,
      body,
      signature: request.headers[RELAY_SIGNATURE_HEADER],
    });
    if (!verified) return HttpServerResponse.empty({ status: 401 });
    const read = readRelayCallback(body);
    if (read._tag === "Unreadable") {
      yield* Effect.logError(`a callback from the relay was dropped: ${read.why}`);
      return HttpServerResponse.empty({ status: read.status });
    }
    if (read._tag === "Ignored") {
      yield* Effect.logInfo(`the relay sent an event this API does not know: ${read.event}`);
      return HttpServerResponse.empty({ status: 200 });
    }
    return yield* handleRelayCallback(read.callback).pipe(
      Effect.as(HttpServerResponse.empty({ status: 200 })),
      Effect.catchTag("RelayUnavailable", (error) =>
        Effect.as(
          Effect.logWarning("a relay callback could not be finished because the relay did not answer", error),
          HttpServerResponse.empty({ status: 503 }),
        ),
      ),
      Effect.annotateLogs({ relayEvent: read.callback.event, relayEventId: read.callback.id }),
    );
  }).pipe(Effect.catchCause((cause) => answerInternalError("the relay callback", cause as Cause.Cause<unknown>)));

/** The callback route, as `app.ts` mounts it when the relay runs the room. */
export const RelayCallbackLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    // One callback at a time. A room's tracks are published in a burst, and
    // each handler reads the session before deciding: side by side they
    // would all find no session and all try to start it.
    const oneAtATime = yield* Semaphore.make(1);
    yield* router.add("POST", RELAY_CALLBACK_PATH, (request) => relayCallback(request).pipe(Semaphore.withPermit(oneAtATime)));
  }),
);
