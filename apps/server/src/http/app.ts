/**
 * The whole HTTP application, and a way to serve it.
 *
 * Two things answer requests:
 *
 * - the API (`packages/core/src/api.ts`), through the handlers in this folder
 *   (the desktop companion's endpoints among them, which check a code or a
 *   token instead of a session: `companion.ts`);
 * - BetterAuth, for everything under `/api/auth/` (sign-in, sign-up, sign-out);
 * - the LiveKit webhook route (`live.ts`), which checks LiveKit's signature
 *   instead of a session;
 * - when the relay runs the live room, its callback route (`relay.ts`),
 *   which checks the relay's signature.
 *
 * The live room's handlers reach the media server through `LiveRoom`
 * (DECISIONS.md D43). `serveHttpApp` and `serveSite` put LiveKit behind it,
 * as it always was; `serveRelayHttpApp` and `serveRelaySite` take `LiveRoom`
 * from the environment (the relay's, `relay/liveRoom.ts`) and add the
 * callback route.
 *
 * Neither function here picks an implementation of a service. Both take
 * `Auth`, `SessionCommands`, `ClipCommands`, `ReadModels`, `MediaStore`,
 * `ClipRendering`, `LiveKit` and `Companion` from the environment, so production, local development and
 * tests each provide their own.
 */
import { Api } from "@smash-clips/core";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import { createServer } from "node:http";
import { Auth } from "../services/Auth.ts";
import { answerInternalError } from "./errors.ts";
import { HandlersLive } from "./handlers.ts";
import { LiveKitWebhookLive } from "./live.ts";
import { RelayCallbackLive } from "./relay.ts";
import { LiveRoomOverLiveKit } from "../livekit/liveRoom.ts";
import { AdminOnlyLive, AuthenticatedLive } from "./middleware.ts";
import { ModuleApisLive } from "../modules/installed.ts";

/** Where BetterAuth is mounted. It must match the base path BetterAuth itself is configured with. */
export const AUTH_PATH = "/api/auth";

/**
 * Hands a request to BetterAuth and its answer back, both untouched: the
 * handler gets the method, path, query, headers and body the client sent,
 * and the client gets its status, headers (cookies included) and body.
 */
export const authRoute = (handler: (request: Request) => Promise<Response>) =>
  (request: HttpServerRequest.HttpServerRequest) =>
    HttpServerRequest.toWeb(request).pipe(
      Effect.flatMap((webRequest) => Effect.promise(() => handler(webRequest))),
      Effect.map(HttpServerResponse.fromWeb),
      // BetterAuth answers its own errors as responses. If it throws, or the
      // request cannot be read, say nothing about why.
      Effect.catchCause((cause) => answerInternalError("the sign-in handler", cause as Cause.Cause<unknown>)),
    );

/** BetterAuth's endpoints: every method, every path under `/api/auth/`. */
export const AuthRoutesLive = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const auth = yield* Auth;
    yield* router.add("*", `${AUTH_PATH}/*`, authRoute(auth.handler));
  }),
);

/** The API's endpoints, with their handlers and access checks. */
export const ApiLive = HttpApiBuilder.layer(Api).pipe(
  Layer.provide(HandlersLive),
  Layer.provide([AuthenticatedLive, AdminOnlyLive]),
);

/**
 * The whole application as routes on a router. Use it with `HttpRouter.serve`
 * (as `serveHttpApp` does) or `HttpRouter.toWebHandler`.
 */
export const HttpAppLive = Layer.mergeAll(ApiLive, AuthRoutesLive, LiveKitWebhookLive);

/**
 * The same application with the relay's callback route, for when the relay
 * runs the live room. LiveKit's webhook route stays mounted; with LiveKit
 * unconfigured it lets nothing through.
 */
export const RelayHttpAppLive = Layer.mergeAll(HttpAppLive, RelayCallbackLive);

const ModuleRoutesLive = ModuleApisLive.pipe(Layer.provide([AuthenticatedLive, AdminOnlyLive]));

/** The application plus the game modules' own APIs: what the real server serves. */
export const SiteLive = Layer.mergeAll(HttpAppLive, ModuleRoutesLive);

/** `SiteLive` with the relay running the live room. */
export const RelaySiteLive = Layer.mergeAll(RelayHttpAppLive, ModuleRoutesLive);

export interface ServeOptions {
  /** 0 picks a free port; read it back from the `HttpServer` service's `address`. */
  readonly port: number;
  /** The interface to listen on. Defaults to all of them. */
  readonly host?: string;
}

const nodeServer = (options: ServeOptions) =>
  NodeHttpServer.layer(createServer, {
    port: options.port,
    ...(options.host === undefined ? {} : { host: options.host }),
  });

/**
 * Serves the application on a port with Node's HTTP server, for as long as
 * the Layer is alive. The `HttpServer` service is passed on so the caller can
 * read the address it listens on.
 */
export const serveHttpApp = (options: ServeOptions) =>
  HttpRouter.serve(HttpAppLive, { disableListenLog: options.port === 0 }).pipe(
    // LiveKit runs the live room unless a caller serves the relay's variant below.
    Layer.provide(LiveRoomOverLiveKit),
    Layer.provideMerge(nodeServer(options)),
  );

/** `serveHttpApp` with the game modules' APIs as well. Needs their services too (`modules/installed.ts`). */
export const serveSite = (options: ServeOptions) =>
  HttpRouter.serve(SiteLive, { disableListenLog: options.port === 0 }).pipe(
    Layer.provide(LiveRoomOverLiveKit),
    Layer.provideMerge(nodeServer(options)),
  );

/** `serveHttpApp` with the relay running the live room. Needs `LiveRoom`, `Relay` and `RelayNights` too. */
export const serveRelayHttpApp = (options: ServeOptions) =>
  HttpRouter.serve(RelayHttpAppLive, { disableListenLog: options.port === 0 }).pipe(Layer.provideMerge(nodeServer(options)));

/** `serveSite` with the relay running the live room. */
export const serveRelaySite = (options: ServeOptions) =>
  HttpRouter.serve(RelaySiteLive, { disableListenLog: options.port === 0 }).pipe(Layer.provideMerge(nodeServer(options)));
