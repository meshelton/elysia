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
import { BadRequest, Forbidden, NotFound, ServiceUnavailable, Unauthorized } from "effect/http-api/HttpApiError";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Schema from "effect/Schema";
import { CompanionClaim, CompanionFeed, CompanionFeedStatus, ObsFeedLink, ObsFeedRequest } from "./companion.ts";
import { Title } from "./events/common.ts";
import { Id } from "./ids.ts";
import { LiveJoin, LiveStatus } from "./live.ts";
import {
  AdminOverview,
  ClipRequest,
  ClipSummary,
  Invite,
  Match,
  MarkerRequest,
  Marker,
  PublicClip,
  Role,
  SessionDetail,
  SessionSummary,
  User,
  WorkflowAction,
  WorkflowOverview,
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

/**
 * Sign-up is invite-only. The sign-up request to BetterAuth
 * (`POST /api/auth/sign-up/email`) must carry the invite's one-time token in
 * this header; without a valid one it is refused.
 */
export const INVITE_HEADER = "x-invite-token";

/**
 * Signing up with Discord leaves the site for Discord and comes back to
 * BetterAuth's callback, which carries no header of ours. The page puts the
 * invite's token in this cookie just before it leaves; the server reads it
 * where it would read `INVITE_HEADER`, and clears it once the callback has
 * been answered. Path `/api/auth`, `SameSite=Lax` (sent on the return from
 * Discord, a top-level navigation), ten minutes.
 */
export const INVITE_COOKIE = "sc_invite";

/** How people can sign in on this site. */
export const SignInOptions = Schema.Struct({
  /** "Continue with Discord" works here (the site has a Discord app configured). */
  discord: Schema.Boolean,
});
export type SignInOptions = typeof SignInOptions.Type;

/**
 * `NotFound`: the thing does not exist or was deleted. `BadRequest`: the
 * request is well-formed but makes no sense for the thing's current state
 * (a marker past the end of the session, a clip whose out point is before
 * its in point, renaming something already deleted).
 */
const changeErrors = [NotFound, BadRequest];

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
      error: changeErrors,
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
      error: changeErrors,
    }),
  )
  .add(HttpApiEndpoint.get("get", "/api/clips/:clipId", { params: clipId, success: ClipSummary, error: NotFound }))
  .add(
    HttpApiEndpoint.patch("setVisibility", "/api/clips/:clipId/visibility", {
      params: clipId,
      payload: Schema.Struct({ public: Schema.Boolean }),
      success: ClipSummary,
      error: changeErrors,
    }),
  )
  .middleware(Authenticated);

/** No sign-in: clips whose share link was made public (anything else is "not found"), and how to sign in. */
export const PublicApi = HttpApiGroup.make("public")
  .add(HttpApiEndpoint.get("clip", "/api/public/clips/:clipId", { params: clipId, success: PublicClip, error: NotFound }))
  .add(HttpApiEndpoint.get("signInOptions", "/api/public/sign-in-options", { success: SignInOptions }));

const rename = Schema.Struct({ title: Title });

export const AdminApi = HttpApiGroup.make("admin")
  .add(HttpApiEndpoint.get("overview", "/api/admin/overview", { success: AdminOverview }))
  .add(
    HttpApiEndpoint.patch("renameSession", "/api/admin/sessions/:sessionId", {
      params: sessionId,
      payload: rename,
      success: SessionSummary,
      error: changeErrors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("deleteSession", "/api/admin/sessions/:sessionId", {
      params: sessionId,
      success: HttpApiSchema.NoContent,
      error: changeErrors,
    }),
  )
  .add(
    // Assemble an assembled session again from its recordings as they are now (D46): a durable run
    // of its own, shown in the workflows list. Markers, matches and clips are left as they are.
    // `BadRequest`: the session is not assembled.
    HttpApiEndpoint.post("reassembleSession", "/api/admin/sessions/:sessionId/reassemble", {
      params: sessionId,
      success: Schema.Struct({ workflow: Schema.String, executionId: Schema.String }),
      error: changeErrors,
    }),
  )
  .add(
    // On the relay: make the night's files again from its packet log (D46), then reassemble.
    // `BadRequest`: the night is still being recorded, or the site does not run the relay.
    HttpApiEndpoint.post("remakeSessionFiles", "/api/admin/sessions/:sessionId/remake-files", {
      params: sessionId,
      success: HttpApiSchema.NoContent,
      error: [NotFound, BadRequest, ServiceUnavailable],
    }),
  )
  .add(
    HttpApiEndpoint.patch("renameClip", "/api/admin/clips/:clipId", {
      params: clipId,
      payload: rename,
      success: ClipSummary,
      error: changeErrors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("deleteClip", "/api/admin/clips/:clipId", {
      params: clipId,
      success: HttpApiSchema.NoContent,
      error: changeErrors,
    }),
  )
  .add(HttpApiEndpoint.get("listUsers", "/api/admin/users", { success: Schema.Array(User) }))
  .add(
    HttpApiEndpoint.patch("setRole", "/api/admin/users/:userId", {
      params: { userId: Schema.String },
      payload: Schema.Struct({ role: Role }),
      success: User,
      // BadRequest: an admin may not remove their own admin role.
      error: changeErrors,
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

/**
 * The live room. `ServiceUnavailable` means the media server is off;
 * `NotFound` means nothing is being recorded right now.
 */
export const LiveApi = HttpApiGroup.make("live")
  .add(HttpApiEndpoint.get("status", "/api/live", { success: LiveStatus }))
  .add(
    // Makes the night's room if there is none yet, and a token for this user in it.
    HttpApiEndpoint.post("join", "/api/live/join", { success: LiveJoin, error: ServiceUnavailable }),
  )
  .add(
    // "Clip that!": a marker at this moment. The server stamps the time.
    HttpApiEndpoint.post("clipThat", "/api/live/markers", {
      payload: Schema.Struct({ label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))) }),
      success: Marker,
      error: changeErrors,
    }),
  )
  .add(
    // "New match": a match that starts now. Ends the match in progress, if any.
    HttpApiEndpoint.post("startMatch", "/api/live/matches", {
      payload: Schema.Struct({ mode: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))) }),
      success: Match,
      error: changeErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("endMatch", "/api/live/matches/:matchId/end", {
      params: { matchId: Id },
      success: Match,
      error: changeErrors,
    }),
  )
  .add(
    // "Go live with OBS": a one-time link that hands a feed to the desktop
    // companion (`companion.ts`). Makes the night's room if there is none yet.
    HttpApiEndpoint.post("obsFeed", "/api/live/obs-feeds", {
      payload: ObsFeedRequest,
      success: ObsFeedLink,
      error: ServiceUnavailable,
    }),
  )
  .middleware(Authenticated);

/**
 * What the desktop companion calls (`companion.ts`). No sign-in: the code
 * from the link is the proof for `claim`, and the feed token it answers
 * with, sent as `Authorization: Bearer <feedToken>`, is the proof for the
 * other two. `Unauthorized`: the code or token is wrong, used or out of
 * date. `ServiceUnavailable`: the media server is off.
 */
const companionErrors = [Unauthorized, ServiceUnavailable];

export const CompanionApi = HttpApiGroup.make("companion")
  .add(
    HttpApiEndpoint.post("claim", "/api/companion/feeds", {
      payload: CompanionClaim,
      success: CompanionFeed,
      error: companionErrors,
    }),
  )
  .add(HttpApiEndpoint.get("status", "/api/companion/feed", { success: CompanionFeedStatus, error: companionErrors }))
  .add(
    // The person stopped the feed themselves. Stopping one that is already gone is fine.
    HttpApiEndpoint.delete("stop", "/api/companion/feed", { success: HttpApiSchema.NoContent, error: companionErrors }),
  );

export const LiveAdminApi = HttpApiGroup.make("liveAdmin")
  .add(
    // "Stop for the night": ends the session and closes the room for everyone.
    HttpApiEndpoint.post("end", "/api/live/end", { success: HttpApiSchema.NoContent, error: changeErrors }),
  )
  .middleware(AdminOnly);

const workflowRun = { workflow: Schema.String, executionId: Schema.String };

/**
 * Durable work, for the admin: what is running, waiting or failed, and the
 * three things that can be done to a run. The actions answer 200 either way;
 * `ok` says whether the run took it.
 */
export const WorkflowsApi = HttpApiGroup.make("workflows")
  .add(HttpApiEndpoint.get("overview", "/api/admin/workflows", { success: WorkflowOverview }))
  .add(
    // A failed run goes on from its failed step.
    HttpApiEndpoint.post("resume", "/api/admin/workflows/:workflow/:executionId/resume", {
      params: workflowRun,
      success: WorkflowAction,
    }),
  )
  .add(
    // The run ends where it is. Its workflow tidies up (an abandoned clip is recorded as failed).
    HttpApiEndpoint.post("abandon", "/api/admin/workflows/:workflow/:executionId/abandon", {
      params: workflowRun,
      success: WorkflowAction,
    }),
  )
  .add(
    // A run that failed, ended or was abandoned starts over from its first step.
    HttpApiEndpoint.post("restart", "/api/admin/workflows/:workflow/:executionId/restart", {
      params: workflowRun,
      success: WorkflowAction,
    }),
  )
  .add(
    // A night's recorded game feed is watched by its game's detector (D47), whose run then replaces
    // every earlier one. For a night assembled before that was switched on, or a night of no game yet:
    // `moduleId` says which game it is. `ok` is false when there is nothing to watch with.
    HttpApiEndpoint.post("detect", "/api/admin/sessions/:sessionId/detect", {
      params: { sessionId: Id },
      payload: Schema.Struct({ moduleId: Schema.optionalKey(Schema.String) }),
      success: WorkflowAction,
    }),
  )
  .middleware(AdminOnly);

/**
 * LiveKit posts its webhooks here. It is not part of the typed API: the
 * server checks LiveKit's signature over the raw body instead of a session.
 */
export const LIVEKIT_WEBHOOK_PATH = "/api/webhooks/livekit";

/**
 * The relay posts its callbacks to `RELAY_CALLBACK_PATH` (`relay.ts`),
 * `/api/webhooks/relay`, when it runs the room instead of LiveKit. Like
 * LiveKit's webhooks it is not part of the typed API: the server checks the
 * relay's signature over the raw body.
 */

export const Api = HttpApi.make("SmashClips")
  .add(AccountApi)
  .add(SessionsApi)
  .add(ClipsApi)
  .add(PublicApi)
  .add(AdminApi)
  .add(LiveApi)
  .add(LiveAdminApi)
  .add(CompanionApi)
  .add(WorkflowsApi);
