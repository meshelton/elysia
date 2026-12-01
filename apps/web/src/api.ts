/**
 * The typed API client, derived from the same definition the server
 * implements (`@smash-clips/core`). Requests go to this origin and carry the
 * session cookie.
 *
 *   const sessions = await run((api) => api.sessions.list());
 */
import { Api } from "@smash-clips/core";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

// The API is on the page's own origin. The client needs it spelled out: a
// bare path like "/api/sessions" is not a URL it can request.
const client = Effect.suspend(() => HttpApiClient.make(Api, { baseUrl: location.origin })).pipe(
  Effect.provide(FetchHttpClient.layer),
);

export type ApiClient = Effect.Success<typeof client>;

/**
 * Call the API. Rejects with the endpoint's typed error itself (e.g. a
 * `NotFound`, so `error._tag === "NotFound"`), or with a transport error.
 *
 * `Effect.runPromise` would reject with a wrapper around the error instead,
 * which callers checking `_tag` would not recognise.
 */
export const run = async <A, E>(call: (api: ApiClient) => Effect.Effect<A, E>): Promise<A> => {
  const exit = await Effect.runPromiseExit(Effect.flatMap(client, call) as Effect.Effect<A, E>);
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
};
