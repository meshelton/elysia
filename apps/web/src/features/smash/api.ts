/**
 * The typed client for the Smash pages' API, derived from the definition
 * the server implements (`@smash-clips/module-smash`), as `src/api.ts` is
 * for the core's.
 *
 *   const stats = await runSmash((api) => api.smash.stats());
 */
import { SmashHttpApi } from "@smash-clips/module-smash";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { reportApiError } from "../../app/signedIn.ts";

const client = Effect.suspend(() => HttpApiClient.make(SmashHttpApi, { baseUrl: location.origin })).pipe(
  Effect.provide(FetchHttpClient.layer),
);

export type SmashClient = Effect.Success<typeof client>;

/**
 * Call the Smash API as the signed-in user. Rejects with the endpoint's
 * typed error itself (`error._tag === "NotFound"`), and tells the shell when
 * the sign-in has run out.
 */
export const runSmash = async <A, E>(call: (api: SmashClient) => Effect.Effect<A, E>): Promise<A> => {
  const exit = await Effect.runPromiseExit(Effect.flatMap(client, call) as Effect.Effect<A, E>);
  if (Exit.isSuccess(exit)) return exit.value;
  const error = Cause.squash(exit.cause);
  reportApiError(error);
  throw error;
};
