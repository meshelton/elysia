/**
 * What the desktop companion calls: the `companion` endpoints of the API
 * (`packages/core/src/companion.ts` is the contract).
 *
 * None of this is behind sign-in. The companion has no cookie; it has the
 * one-time code from the link the room page opened, and after trading that
 * in, a feed token it sends as `Authorization: Bearer <feedToken>`. Both
 * are checked by the plain functions in `../companion/codes.ts`.
 *
 * - 401: the code or token is wrong, used or out of date, or the night it
 *   was for is over.
 * - 503: the media server is off or did not answer. A code is not used up
 *   by a 503, so the companion can try again.
 */
import {
  Api,
  feedIdentity,
  OBS_FEED_FPS,
  OBS_FEED_VIDEO_KBPS,
  obsFeedKey,
} from "@smash-clips/core";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { ServiceUnavailable, Unauthorized } from "effect/http-api/HttpApiError";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import { bearerToken, feedState } from "../companion/codes.ts";
import { sessionIdOfRoom } from "../livekit/room.ts";
import { Companion } from "../services/Companion.ts";
import { LiveKit, LiveKitUnavailable } from "../services/LiveKit.ts";
import { ReadModels } from "../services/ReadModels.ts";
import { answerInternalError } from "./errors.ts";

/**
 * Like `answering` in `errors.ts`, for these endpoints' two declared
 * failures. Everything else is logged and answered with a bare 500.
 */
const answeringCompanion =
  (where: string) =>
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A | HttpServerResponse.HttpServerResponse, Unauthorized | ServiceUnavailable, R> =>
    Effect.exit(effect).pipe(
      Effect.flatMap(
        (exit): Effect.Effect<A | HttpServerResponse.HttpServerResponse, Unauthorized | ServiceUnavailable> => {
          if (Exit.isSuccess(exit)) return Effect.succeed(exit.value);
          const failure = Cause.squash(exit.cause);
          if (failure instanceof Unauthorized) return Effect.fail(new Unauthorized());
          if (failure instanceof ServiceUnavailable || failure instanceof LiveKitUnavailable) {
            return Effect.fail(new ServiceUnavailable());
          }
          return answerInternalError(where, exit.cause);
        },
      ),
    );

/** The feed a request is about, from its bearer token. */
const feedOf = (request: HttpServerRequest) =>
  Effect.gen(function* () {
    const companion = yield* Companion;
    const token = bearerToken(request.headers["authorization"]);
    const claims = token === undefined ? undefined : yield* companion.readFeedToken(token);
    return claims ?? (yield* Effect.fail(new Unauthorized()));
  });

export const CompanionHandlersLive = HttpApiBuilder.group(Api, "companion", (handlers) =>
  handlers
    .handle("claim", ({ payload }) =>
      Effect.gen(function* () {
        const companion = yield* Companion;
        const livekit = yield* LiveKit;
        const readModels = yield* ReadModels;
        const claims = yield* companion.redeemCode(payload.code);
        if (claims === undefined) return yield* Effect.fail(new Unauthorized());

        const makeFeed = Effect.gen(function* () {
          const room = sessionIdOfRoom(claims.room);
          if (room === undefined) return yield* Effect.fail(new Unauthorized());
          // The night the link was made for may have ended since.
          const session = yield* readModels.getSession(room);
          if (session !== undefined && session.status !== "recording") return yield* Effect.fail(new Unauthorized());
          // Normally the room is there and this changes nothing. Should it
          // have closed since the link was made, it must come back as a room
          // that records: an ingress alone would have LiveKit open a plain
          // one, and the feed would look fine and be recorded nowhere.
          yield* livekit.createRoom(room);
          const identity = feedIdentity(claims.userId, obsFeedKey(claims.label, claims.nonce));
          const ingress = yield* livekit.createFeedIngress({ room, identity, name: claims.userName, label: claims.label });
          return {
            label: claims.label,
            ownerName: claims.userName,
            whipUrl: ingress.whipUrl,
            streamKey: ingress.streamKey,
            feedToken: yield* companion.issueFeedToken({ ingressId: ingress.ingressId, room, userId: claims.userId }),
            videoBitrateKbps: OBS_FEED_VIDEO_KBPS,
            fps: OBS_FEED_FPS,
          };
        });
        // Whatever stopped it, no feed was made: the code is good again.
        return yield* makeFeed.pipe(Effect.tapCause(() => companion.releaseCode(claims)));
      }).pipe(answeringCompanion("companion.claim")),
    )
    .handle("status", ({ request }) =>
      Effect.gen(function* () {
        const feed = yield* feedOf(request);
        const room = sessionIdOfRoom(feed.room);
        if (room === undefined) return yield* Effect.fail(new Unauthorized());
        const session = yield* (yield* ReadModels).getSession(room);
        if (session !== undefined) return { state: feedState({ sessionStatus: session.status, roomOpen: false }) };
        // Nobody has published yet, so LiveKit is the only record of the night.
        const rooms = yield* (yield* LiveKit).listRooms;
        return { state: feedState({ sessionStatus: undefined, roomOpen: rooms.includes(room) }) };
      }).pipe(answeringCompanion("companion.status")),
    )
    .handle("stop", ({ request }) =>
      Effect.gen(function* () {
        const feed = yield* feedOf(request);
        // Deleting the ingress also takes its participant out of the room,
        // which ends the feed's recordings like any other track's.
        yield* (yield* LiveKit).deleteIngress(feed.ingressId);
      }).pipe(answeringCompanion("companion.stop")),
    ),
);
