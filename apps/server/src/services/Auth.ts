/**
 * Accounts: BetterAuth behind a small interface.
 *
 * Sign-in, sign-up and sign-out are BetterAuth's own HTTP endpoints, served
 * by `handler` under `/api/auth/*`. Everything else trusts the session it
 * creates, read with `userFromHeaders`.
 *
 * Sign-up is invite-only: creating an account needs an unused, unexpired
 * invite, which also sets the new user's role. The first account, created
 * with `bootstrapAdmin`, is the exception.
 */
import type { Invite, Role, SignInOptions, User } from "@smash-clips/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class AuthError extends Schema.TaggedError<AuthError>()("AuthError", {
  message: Schema.String,
}) {}

export class UserNotFound extends Schema.TaggedError<UserNotFound>()("UserNotFound", {
  userId: Schema.String,
}) {}

/** The change would leave the site with no admin at all. */
export class LastAdmin extends Schema.TaggedError<LastAdmin>()("LastAdmin", {
  userId: Schema.String,
}) {}

export class InviteNotFound extends Schema.TaggedError<InviteNotFound>()("InviteNotFound", {
  inviteId: Schema.String,
}) {}

export interface AuthShape {
  /** BetterAuth's request handler, to mount at `/api/auth/*`. */
  readonly handler: (request: Request) => Promise<Response>;
  /** How people can sign in here: email always, Discord when the site has a Discord app. */
  readonly signInOptions: SignInOptions;
  /** The signed-in user for a request's headers (its session cookie), if any. */
  readonly userFromHeaders: (headers: Headers) => Effect.Effect<User | undefined, AuthError>;
  readonly listUsers: Effect.Effect<ReadonlyArray<User>, AuthError>;
  readonly setRole: (userId: string, role: Role) => Effect.Effect<User, UserNotFound | LastAdmin | AuthError>;
  readonly listInvites: Effect.Effect<ReadonlyArray<Invite>, AuthError>;
  /** Makes an invite and the sign-up link that carries its one-time token. */
  readonly createInvite: (input: {
    role: Role;
    createdByUserId: string;
  }) => Effect.Effect<{ invite: Invite; url: string }, AuthError>;
  readonly revokeInvite: (inviteId: string) => Effect.Effect<void, InviteNotFound | AuthError>;
  /**
   * Creates the first admin from an email and password if there are no users
   * at all. Does nothing otherwise. Run at start-up from configuration.
   */
  readonly bootstrapAdmin: (input: {
    email: string;
    password: string;
    name: string;
  }) => Effect.Effect<void, AuthError>;
}

export class Auth extends Context.Service<Auth, AuthShape>()("SmashClips.Auth") {}
