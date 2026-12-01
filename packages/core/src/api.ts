/**
 * The HTTP API, as one definition. The server implements it; the web app
 * derives a typed client from it.
 *
 * Sign-in itself is not here: BetterAuth serves `/api/auth/*` with its own
 * handler, and its session cookie is what the `Authenticated` middleware reads.
 */
import * as Context from "effect/Context";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import { Forbidden, NotFound, Unauthorized } from "effect/http-api/HttpApiError";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Schema from "effect/Schema";
import { Title } from "./events/common.ts";
import { Id } from "./ids.ts";
import {
  AdminOverview,
  ClipRequest,
  ClipSummary,
  Invite,
  MarkerRequest,
  Marker,
  Role,
  SessionDetail,
  SessionSummary,
  User,
} from "./model.ts";

/** The signed-in user, available to every handler behind `Authenticated`. */
export class CurrentUser extends Context.Service<CurrentUser, User>()("SmashClips.CurrentUser") {}

/** Requires a signed-in member or admin. Guests have no archive access. */
export class Authenticated extends HttpApiMiddleware.Service<Authenticated, { provides: CurrentUser }>()(
  "SmashClips.Authenticated",
  { error: [Unauthorized, Forbidden] },
) {}

/** Requires a signed-in admin. */
export class AdminOnly extends HttpApiMiddleware.Service<AdminOnly, { provides: CurrentUser }>()(
  "SmashClips.AdminOnly",
  { error: [Unauthorized, Forbidden] },
) {}

const sessionId = { sessionId: Id };
const clipId = { clipId: Id };

export const AccountApi = HttpApiGroup.make("account")
  .add(HttpApiEndpoint.get("me", "/api/me", { success: User }))
  .middleware(Authenticated);

export const SessionsApi = HttpApiGroup.make("sessions")
  .add(HttpApiEndpoint.get("list", "/api/sessions", { success: Schema.Array(SessionSummary) }))
  .add(
    HttpApiEndpoint.get("get", "/api/sessions/:sessionId", {
      params: sessionId,
      success: SessionDetail,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.post("addMarker", "/api/sessions/:sessionId/markers", {
      params: sessionId,
      payload: MarkerRequest,
      success: Marker,
      error: NotFound,
    }),
  )
  .middleware(Authenticated);

export const ClipsApi = HttpApiGroup.make("clips")
  .add(
    // Returns at once with status "rendering"; poll `get` until it is ready or failed.
    HttpApiEndpoint.post("create", "/api/sessions/:sessionId/clips", {
      params: sessionId,
      payload: ClipRequest,
      success: ClipSummary,
      error: NotFound,
    }),
  )
  .add(HttpApiEndpoint.get("get", "/api/clips/:clipId", { params: clipId, success: ClipSummary, error: NotFound }))
  .add(
    HttpApiEndpoint.patch("setVisibility", "/api/clips/:clipId/visibility", {
      params: clipId,
      payload: Schema.Struct({ public: Schema.Boolean }),
      success: ClipSummary,
      error: NotFound,
    }),
  )
  .middleware(Authenticated);

/** No sign-in: only clips whose share link was made public. Anything else is "not found". */
export const PublicApi = HttpApiGroup.make("public").add(
  HttpApiEndpoint.get("clip", "/api/public/clips/:clipId", { params: clipId, success: ClipSummary, error: NotFound }),
);

const rename = Schema.Struct({ title: Title });

export const AdminApi = HttpApiGroup.make("admin")
  .add(HttpApiEndpoint.get("overview", "/api/admin/overview", { success: AdminOverview }))
  .add(
    HttpApiEndpoint.patch("renameSession", "/api/admin/sessions/:sessionId", {
      params: sessionId,
      payload: rename,
      success: SessionSummary,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.delete("deleteSession", "/api/admin/sessions/:sessionId", {
      params: sessionId,
      success: HttpApiSchema.NoContent,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.patch("renameClip", "/api/admin/clips/:clipId", {
      params: clipId,
      payload: rename,
      success: ClipSummary,
      error: NotFound,
    }),
  )
  .add(
    HttpApiEndpoint.delete("deleteClip", "/api/admin/clips/:clipId", {
      params: clipId,
      success: HttpApiSchema.NoContent,
      error: NotFound,
    }),
  )
  .add(HttpApiEndpoint.get("listUsers", "/api/admin/users", { success: Schema.Array(User) }))
  .add(
    HttpApiEndpoint.patch("setRole", "/api/admin/users/:userId", {
      params: { userId: Schema.String },
      payload: Schema.Struct({ role: Role }),
      success: User,
      error: NotFound,
    }),
  )
  .add(HttpApiEndpoint.get("listInvites", "/api/admin/invites", { success: Schema.Array(Invite) }))
  .add(
    HttpApiEndpoint.post("createInvite", "/api/admin/invites", {
      payload: Schema.Struct({ role: Role }),
      // The link is only shown once, when the invite is made.
      success: Schema.Struct({ invite: Invite, url: Schema.String }),
    }),
  )
  .add(
    HttpApiEndpoint.delete("revokeInvite", "/api/admin/invites/:inviteId", {
      params: { inviteId: Schema.String },
      success: HttpApiSchema.NoContent,
      error: NotFound,
    }),
  )
  .middleware(AdminOnly);

export const Api = HttpApi.make("SmashClips")
  .add(AccountApi)
  .add(SessionsApi)
  .add(ClipsApi)
  .add(PublicApi)
  .add(AdminApi);
