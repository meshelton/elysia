/**
 * The Smash pages' HTTP API. A definition of its own next to the core's
 * (`packages/core/src/api.ts`), so the core's stays free of any one game;
 * the server serves both and the web app derives a typed client from each.
 *
 * Who may do what follows the rest of the site:
 *
 * - Members read everything and may fix a match, as they may add markers
 *   and make clips. A fix is an event with their name on it, and any fix
 *   can be fixed again.
 * - Saying who a nickname belongs to, and adding a guest, is for admins: it
 *   changes who a person is in every session at once.
 */
import { AdminOnly, Authenticated, Id } from "@smash-clips/core";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import { BadRequest, NotFound } from "effect/http-api/HttpApiError";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";
import { SmashCorrection, SmashMatch, SmashPerson, SmashStats, UnknownName } from "./model.ts";

const Nickname = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

export const SmashApi = HttpApiGroup.make("smash")
  .add(
    // A session's games in order of start, deleted ones included (flagged), so they can be put back.
    HttpApiEndpoint.get("matches", "/api/smash/sessions/:sessionId/matches", {
      params: { sessionId: Id },
      success: Schema.Array(SmashMatch),
      error: NotFound,
    }),
  )
  .add(
    // "Fix this match". `BadRequest`: the correction makes no sense for this match.
    HttpApiEndpoint.post("correct", "/api/smash/matches/:matchId/correction", {
      params: { matchId: Id },
      payload: SmashCorrection,
      success: SmashMatch,
      error: [NotFound, BadRequest],
    }),
  )
  .add(HttpApiEndpoint.get("stats", "/api/smash/stats", { success: SmashStats }))
  // Everyone a match can be given to, with the nicknames they are known by.
  .add(HttpApiEndpoint.get("people", "/api/smash/people", { success: Schema.Array(SmashPerson) }))
  .middleware(Authenticated);

export const SmashAdminApi = HttpApiGroup.make("smashAdmin")
  // The "who is this?" queue.
  .add(HttpApiEndpoint.get("unknownNames", "/api/smash/admin/unknown-names", { success: Schema.Array(UnknownName) }))
  .add(
    // "This nickname is this person." A nickname someone else had moves over.
    HttpApiEndpoint.post("addNickname", "/api/smash/admin/people/:playerId/nicknames", {
      params: { playerId: Id },
      payload: Schema.Struct({ name: Nickname }),
      success: SmashPerson,
      error: [NotFound, BadRequest],
    }),
  )
  .add(
    // Someone who plays but has no account here.
    HttpApiEndpoint.post("addGuest", "/api/smash/admin/people", {
      payload: Schema.Struct({ displayName: Nickname, nickname: Schema.optionalKey(Nickname) }),
      success: SmashPerson,
      error: [NotFound, BadRequest],
    }),
  )
  .middleware(AdminOnly);

export const SmashHttpApi = HttpApi.make("SmashClipsSmash").add(SmashApi).add(SmashAdminApi);
