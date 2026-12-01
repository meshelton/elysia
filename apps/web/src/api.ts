/**
 * The typed API client, derived from the same definition the server
 * implements (`@smash-clips/core`). Requests go to this origin and carry the
 * session cookie.
 *
 *   const sessions = await run((api) => api.sessions.list());
 */
import { Api } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

const client = HttpApiClient.make(Api).pipe(Effect.provide(FetchHttpClient.layer));

export type ApiClient = Effect.Success<typeof client>;

/** Call the API. Rejects with the endpoint's typed error (e.g. a `NotFound`) or a transport error. */
export const run = <A, E>(call: (api: ApiClient) => Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(Effect.flatMap(client, call) as Effect.Effect<A, E>);
