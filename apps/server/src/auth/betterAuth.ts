/**
 * The BetterAuth configuration: email and password, sessions in Postgres,
 * a `role` on every user, and the invite rule from `signUp.ts`.
 *
 * Discord sign-in (D51) when the site has a Discord app. The invite rule
 * sits on user creation itself, not on the email sign-up route, so it covers
 * both.
 */
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import type pg from "pg";
import { beforeUserCreated, type SignUpScopeStorage } from "./signUp.ts";
import { toUser } from "./users.ts";

export interface BetterAuthInput {
  readonly pool: pg.Pool;
  /** The site's public origin, e.g. `https://clips.example.com`. */
  readonly baseUrl: string;
  /** Signs session cookies. At least 32 random characters. */
  readonly secret: string;
  readonly scopes: SignUpScopeStorage;
  /** The site's Discord app, for "Continue with Discord". Without it, email and password only. */
  readonly discord?: { readonly clientId: string; readonly clientSecret: string } | undefined;
}

export const makeBetterAuth = ({ pool, baseUrl, secret, scopes, discord }: BetterAuthInput) =>
  betterAuth({
    baseURL: baseUrl,
    basePath: "/api/auth",
    secret,
    database: pool,
    emailAndPassword: { enabled: true },
    // Discord asks for `identify` and `email`. A first Discord sign-in makes a
    // new account, through the same invite rule as the email form (the invite
    // rides in `INVITE_COOKIE`). It is never linked by itself to an existing
    // email account: those emails were never verified (the site sends no
    // mail), and BetterAuth's default, kept here, links only to a verified
    // one. Otherwise anyone with an invite could sign up under a friend's
    // address and be handed the friend's Discord sign-in. Linking is done
    // while signed in, from the account menu (`linkSocial`). D51.
    ...(discord ? { socialProviders: { discord: { clientId: discord.clientId, clientSecret: discord.clientSecret } } } : {}),
    // Linking while signed in proves both sides (the session and Discord's
    // sign-in), so a Discord account with another email may be linked. This
    // does not touch the implicit linking above, which still needs a match
    // and a verified local email.
    account: { accountLinking: { allowDifferentEmails: true } },
    user: {
      additionalFields: {
        // `input: false`: a sign-up request cannot choose its own role. The
        // hook below always overwrites the default.
        role: { type: "string", required: true, defaultValue: "guest", input: false },
      },
    },
    // Ids are random UUIDs everywhere in this project (CLAUDE.md).
    advanced: { database: { generateId: "uuid" } },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            const decision = await beforeUserCreated(pool, scopes.getStore());
            if (!decision.allowed) {
              throw new APIError("FORBIDDEN", { code: decision.code, message: decision.message });
            }
            return { data: { ...user, role: decision.role } };
          },
          // Runs once BetterAuth's sign-up transaction has committed.
          after: async (user) => {
            const scope = scopes.getStore();
            if (scope) scope.createdUser = toUser(user);
          },
        },
      },
    },
  });

export type BetterAuthInstance = ReturnType<typeof makeBetterAuth>;
