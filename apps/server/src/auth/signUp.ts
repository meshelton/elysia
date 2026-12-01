/**
 * The invite rule for creating accounts.
 *
 * BetterAuth creates users from inside its own request handling, so the rule
 * is enforced in its "before a user is created" database hook. That hook sees
 * only the user being created; what it needs to know about the surrounding
 * call (which invite token came with the request, or that this is the
 * bootstrap admin) travels in a `SignUpScope` held in AsyncLocalStorage.
 *
 * The flow for one sign-up request:
 *   1. `beforeUserCreated` claims the invite (atomically) and sets the role.
 *   2. BetterAuth creates the user, inside its own transaction.
 *   3. `settleSignUp`, once the response is known, either records who used
 *      the invite or, if the sign-up failed after the claim, releases it.
 */
import type { AsyncLocalStorage } from "node:async_hooks";
import type { Role, User } from "@smash-clips/core";
import type pg from "pg";
import { claimInvite, markInviteUsed, releaseInvite } from "./invites.ts";

export type SignUpScope =
  /** `bootstrapAdmin`: no invite needed, the role is given. */
  | { readonly kind: "bootstrap"; readonly role: Role; createdUser?: User }
  /** A request to the handler, with the invite token from its header, if any. */
  | {
      readonly kind: "request";
      readonly inviteToken: string | undefined;
      claimedInviteId?: string;
      createdUser?: User;
    };

export type SignUpDecision =
  | { readonly allowed: true; readonly role: Role }
  | { readonly allowed: false; readonly code: string; readonly message: string };

const refuse = (code: string, message: string): SignUpDecision => ({ allowed: false, code, message });

/**
 * Decides whether a user may be created now, and with which role. Fails
 * closed: a user created outside any scope (some future BetterAuth path
 * nobody thought about) is refused.
 */
export const beforeUserCreated = async (
  pool: pg.Pool,
  scope: SignUpScope | undefined,
): Promise<SignUpDecision> => {
  if (scope === undefined) {
    return refuse("INVITE_REQUIRED", "Signing up needs an invite");
  }
  if (scope.kind === "bootstrap") {
    return { allowed: true, role: scope.role };
  }
  if (scope.inviteToken === undefined || scope.inviteToken === "") {
    return refuse("INVITE_REQUIRED", "Signing up needs an invite");
  }
  if (scope.claimedInviteId !== undefined) {
    // One request, one account.
    return refuse("INVITE_INVALID", "This invite was already used");
  }
  const claim = await claimInvite(pool, scope.inviteToken);
  if (claim === undefined) {
    return refuse("INVITE_INVALID", "This invite is not valid: it was used, revoked or has expired");
  }
  scope.claimedInviteId = claim.inviteId;
  return { allowed: true, role: claim.role };
};

/**
 * Runs after the handler has answered. `succeeded` is whether the response
 * was a success, which for sign-up means BetterAuth's transaction committed.
 * Returns the user that now exists, if this request created one.
 */
export const settleSignUp = async (
  pool: pg.Pool,
  scope: SignUpScope,
  succeeded: boolean,
): Promise<User | undefined> => {
  const created = succeeded ? scope.createdUser : undefined;
  if (scope.kind === "request" && scope.claimedInviteId !== undefined) {
    if (created) await markInviteUsed(pool, scope.claimedInviteId, created.id);
    else await releaseInvite(pool, scope.claimedInviteId);
  }
  return created;
};

export type SignUpScopeStorage = AsyncLocalStorage<SignUpScope>;
