/**
 * The live room's HTTP side: the `live` and `liveAdmin` endpoints of the API,
 * and the route LiveKit posts its webhooks to.
 *
 * The rules are plain functions elsewhere (`../livekit/room.ts` for the
 * room, `../livekit/sessionWebhooks.ts` for what a webhook does). What is
 * here is the wiring: read, call, answer.
 *
 * "Now" is always the server's clock. The room page never sends a time, so
 * two people's clocks cannot disagree about where a marker or a match goes.
 */
import {
  Api,
  companionLink,
  CurrentUser,
  DEFAULT_FEED_LABEL,
  LIVEKIT_WEBHOOK_PATH,
  newId,
  Timestamp,
  type Cause as EventCause,
  type User,
} from "@smash-clips/core";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { ServiceUnavailable } from "effect/http-api/HttpApiError";
import * as HttpRouter from "effect/http/HttpRouter";
import type { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { randomBytes } from "node:crypto";
import { handleLiveKitEvent, type HandleOptions } from "../livekit/sessionWebhooks.ts";
import { roomToJoin, secondsInto, sessionIdOfRoom } from "../livekit/room.ts";
import { MatchCommands, SessionCommands } from "../services/Commands.ts";
import { Companion } from "../services/Companion.ts";
import { LiveKit, LiveKitUnavailable } from "../services/LiveKit.ts";
import { ReadModels, type MatchRecord, type SessionRecord } from "../services/ReadModels.ts";
import { SessionAssembly } from "../services/SessionAssembly.ts";
import { answering, answerInternalError, ApiNotFound } from "./errors.ts";

/** Every command a person triggers through the API is recorded as caused by them. */
const causedBy = (user: User): { cause: EventCause } => ({ cause: { _tag: "User", userId: user.id } });

const DEFAULT_MARKER_LABEL = "Clip that!";

/** The session being recorded right now: the newest, should there ever be more than one. */
const liveSession = Effect.gen(function* () {
  const readModels = yield* ReadModels;
  // Oldest first, so the newest is last.
  return (yield* readModels.listSessionsWithStatus("recording")).at(-1);
});

/** The session being recorded, or the API's `NotFound` when nothing is. */
const liveSessionOrNotFound = Effect.flatMap(liveSession, (session) =>
  session === undefined ? Effect.fail(new ApiNotFound()) : Effect.succeed(session),
);

const matchView = (match: MatchRecord) => ({
  id: match.id,
  sessionId: match.sessionId,
  startedAt: match.startedAt,
  ...(match.endedAt === undefined ? {} : { endedAt: match.endedAt }),
  ...(match.mode === undefined ? {} : { mode: match.mode }),
});

/**
 * Like `answering` in `errors.ts`, for the endpoints that declare
 * `ServiceUnavailable`: the media server being off or not answering is a
 * 503, and everything else is logged and answered with a bare 500.
 */
const answeringUnavailable =
  (where: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | HttpServerResponse.HttpServerResponse, ServiceUnavailable, R> =>
    Effect.exit(effect).pipe(
      Effect.flatMap((exit): Effect.Effect<A | HttpServerResponse.HttpServerResponse, ServiceUnavailable> => {
        if (Exit.isSuccess(exit)) return Effect.succeed(exit.value);
        const failure = Cause.squash(exit.cause);
        return failure instanceof ServiceUnavailable || failure instanceof LiveKitUnavailable
          ? Effect.fail(new ServiceUnavailable())
          : answerInternalError(where, exit.cause);
      }),
    );

export const LiveLive = HttpApiBuilder.group(Api, "live", (handlers) =>
  Effect.gen(function* () {
    // Two people opening the room at the same moment must end up in the same
    // room, so finding or making it happens for one request at a time.
    const joining = yield* Semaphore.make(1);

    /** The room for tonight: the one in use, or a new one. */
    const findOrMakeRoom = Effect.gen(function* () {
      const livekit = yield* LiveKit;
      const readModels = yield* ReadModels;
      const open = yield* livekit.listRooms;
      const rooms = yield* Effect.forEach(open, (room) => {
        const sessionId = sessionIdOfRoom(room);
        // A room we did not name is not one of ours; leave it out.
        if (sessionId === undefined) return Effect.succeed([]);
        return readModels.getSession(sessionId).pipe(Effect.map((session) => [{ room, status: session?.status }]));
      });
      const existing = roomToJoin(rooms.flat());
      if (existing !== undefined) return existing;
      // The room's name becomes the session's id when someone first publishes.
      const room: string = newId();
      yield* livekit.createRoom(room);
      return room;
    }).pipe(Semaphore.withPermit(joining));

    return handlers
      .handle("status", () =>
        Effect.gen(function* () {
          const livekit = yield* LiveKit;
          const available = yield* livekit.available;
          const session = yield* liveSession;
          return {
            available,
            ...(session === undefined
              ? {}
              : { session: { id: session.id, title: session.title, startedAt: Timestamp.make(session.startedAt) } }),
          };
        }).pipe(answering("live.status", "none")),
      )
      .handle("join", () =>
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          const livekit = yield* LiveKit;
          const url = livekit.publicUrl;
          if (url === undefined || !(yield* livekit.available)) return yield* Effect.fail(new ServiceUnavailable());
          const room = yield* findOrMakeRoom;
          // The identity is the user's id: recordings are filed under it, and
          // a feed's owner is read back from it.
          const token = yield* livekit.tokenFor({ identity: user.id, name: user.name, room });
          return { url, token, room };
        }).pipe(answeringUnavailable("live.join")),
      )
      .handle("clipThat", ({ payload }) =>
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          const sessions = yield* SessionCommands;
          const readModels = yield* ReadModels;
          const session = yield* liveSessionOrNotFound;
          const marker = {
            at: secondsInto(session, yield* Clock.currentTimeMillis),
            label: payload.label?.trim() || DEFAULT_MARKER_LABEL,
            source: "user" as const,
          };
          const markerId = yield* sessions.addMarker(session.id, marker, causedBy(user));
          yield* readModels.caughtUp;
          return { markerId, ...marker };
        }).pipe(answering("live.clipThat", "change")),
      )
      .handle("startMatch", ({ payload }) =>
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          const matches = yield* MatchCommands;
          const readModels = yield* ReadModels;
          const session = yield* liveSessionOrNotFound;
          const now = secondsInto(session, yield* Clock.currentTimeMillis);
          // "New match" also means "the last one is over": one button is
          // enough between games.
          const detail = yield* readModels.getSession(session.id);
          const inProgress = (detail?.matches ?? []).filter((match) => match.endedAt === undefined);
          yield* Effect.forEach(inProgress, (match) => matches.end(match.id, { endedAt: now }, causedBy(user)), {
            discard: true,
          });
          const match = {
            matchId: newId(),
            sessionId: session.id,
            startedAt: now,
            ...(payload.mode === undefined ? {} : { mode: payload.mode }),
          };
          yield* matches.start(match, causedBy(user));
          yield* readModels.caughtUp;
          const { matchId, ...rest } = match;
          return { id: matchId, ...rest };
        }).pipe(answering("live.startMatch", "change")),
      )
      .handle("endMatch", ({ params }) =>
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          const matches = yield* MatchCommands;
          const readModels = yield* ReadModels;
          const session = yield* liveSessionOrNotFound;
          const match = yield* readModels.getMatch(params.matchId);
          // A match of an earlier night is not one the live room can end.
          if (match === undefined || match.sessionId !== session.id) return yield* Effect.fail(new ApiNotFound());
          const endedAt = secondsInto(session, yield* Clock.currentTimeMillis);
          yield* matches.end(match.id, { endedAt }, causedBy(user));
          yield* readModels.caughtUp;
          return matchView({ ...match, endedAt });
        }).pipe(answering("live.endMatch", "change")),
      )
      .handle("obsFeed", ({ payload }) =>
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          const livekit = yield* LiveKit;
          const companion = yield* Companion;
          if (livekit.publicUrl === undefined || !(yield* livekit.available)) return yield* Effect.fail(new ServiceUnavailable());
          // The same room `join` gives: the person need not be in it yet.
          const room = yield* findOrMakeRoom;
          // Nothing is made on the media server until the companion trades
          // the code in, so a link nobody opens leaves nothing behind.
          const { code, expiresInSeconds } = yield* companion.issueCode({
            userId: user.id,
            userName: user.name,
            label: payload.label.trim() || DEFAULT_FEED_LABEL,
            room,
            nonce: randomBytes(6).toString("hex"),
          });
          return { link: companionLink(companion.site, code), expiresInSeconds };
        }).pipe(answeringUnavailable("live.obsFeed")),
      );
  }),
);

export const LiveAdminLive = HttpApiBuilder.group(Api, "liveAdmin", (handlers) =>
  handlers.handle("end", () =>
    Effect.gen(function* () {
      const user = yield* CurrentUser;
      const sessions = yield* SessionCommands;
      const readModels = yield* ReadModels;
      const livekit = yield* LiveKit;
      const session: SessionRecord = yield* liveSessionOrNotFound;
      // The session first: from here on the night is over whatever happens
      // to the room, and nothing published late is added to it.
      yield* sessions.end(session.id, { endedAt: new Date(yield* Clock.currentTimeMillis) }, causedBy(user));
      // No more streaming in from OBS. Left behind, an ingress would let OBS
      // reconnect into a room LiveKit makes afresh, which records nothing.
      yield* livekit.deleteIngresses(session.id).pipe(Effect.catchTag("LiveKitUnavailable", () => Effect.void));
      // Closing the room disconnects everyone and finishes every recording.
      // Each sends an `egress_ended` webhook, and the last of them starts
      // assembly (`sessionWebhooks.ts`).
      const closed = yield* livekit.deleteRoom(session.id).pipe(
        Effect.as(true),
        Effect.catchTag("LiveKitUnavailable", () => Effect.succeed(false)),
      );
      yield* readModels.caughtUp;
      if (closed) return;
      // The media server is already gone, so no webhook will ever come:
      // nothing is being recorded any more, and the session is finished here.
      // As after the last webhook: a night that recorded nothing is
      // deleted, any other is assembled.
      const detail = yield* readModels.getSession(session.id);
      if ((detail?.recordedTracks.length ?? 0) === 0) yield* sessions.delete(session.id, causedBy(user));
      else yield* (yield* SessionAssembly).start(session.id);
      yield* readModels.caughtUp;
    }).pipe(answering("liveAdmin.end", "change")),
  ),
);

/**
 * Answers one webhook from LiveKit. It is not behind sign-in: the signature
 * over the raw body is the check, so the body is read as text and never
 * parsed before it is verified.
 *
 * - 401: no valid signature. Nothing in the body was acted on.
 * - 200: handled, including events that needed nothing done.
 * - 500: our own storage failed. LiveKit will deliver the event again, and
 *   the idempotency keys make that safe.
 */
export const liveKitWebhook = (options?: HandleOptions) => (request: HttpServerRequest) =>
  Effect.gen(function* () {
    const livekit = yield* LiveKit;
    const body = yield* request.text;
    const event = yield* livekit.readWebhook(body, request.headers["authorization"]);
    yield* handleLiveKitEvent(event, options);
    return HttpServerResponse.empty({ status: 200 });
  }).pipe(
    Effect.catchTag("WebhookRejected", () => Effect.succeed(HttpServerResponse.empty({ status: 401 }))),
    Effect.catchCause((cause) => answerInternalError("the LiveKit webhook", cause as Cause.Cause<unknown>)),
  );

/** The webhook route, `POST /api/webhooks/livekit`. */
export const LiveKitWebhookRouteLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    // One webhook at a time. A room's tracks are published in a burst, and
    // each handler reads the session before deciding: side by side they
    // would all find no session and all try to start it.
    const oneAtATime = yield* Semaphore.make(1);
    const handle = liveKitWebhook();
    yield* router.add("POST", LIVEKIT_WEBHOOK_PATH, (request) => handle(request).pipe(Semaphore.withPermit(oneAtATime)));
  }),
);

/**
 * The services the live room needs beyond those the rest of the API already
 * has. `apps/server/src/app/layers.ts` does not provide them yet.
 */
type NotWiredYet = LiveKit | MatchCommands | SessionAssembly;

/** Both groups' handlers, as `handlers.ts` mounts them. */
export const LiveHandlersLive = Layer.mergeAll(LiveLive, LiveAdminLive);

/** The webhook route, as `app.ts` mounts it. */
export const LiveKitWebhookLive = LiveKitWebhookRouteLive;
