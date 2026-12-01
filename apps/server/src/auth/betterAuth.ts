/**
 * The BetterAuth configuration: email and password, sessions in Postgres,
 * a `role` on every user, and the invite rule from `signUp.ts`.
 *
 * Discord sign-in is added here later (DECISIONS D20). Because the invite
 * rule sits on user creation itself, not on the email sign-up route, it will
 * cover that too.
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
}

export const makeBetterAuth = ({ pool, baseUrl, secret, scopes }: BetterAuthInput) =>
  betterAuth({
    baseURL: baseUrl,
    basePath: "/api/auth",
    secret,
    database: pool,
    emailAndPassword: { enabled: true },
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
