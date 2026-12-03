/**
 * `Auth` backed by BetterAuth and Postgres.
 *
 * This file is wiring: it opens the pool, creates the tables, and turns the
 * plain functions in `invites.ts`, `users.ts` and `signUp.ts` into the
 * `Auth` service.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { INVITE_HEADER, type User } from "@smash-clips/core";
import { getMigrations } from "better-auth/db/migration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import pg from "pg";
import { Auth, AuthError, InviteNotFound, LastAdmin, UserNotFound } from "../services/Auth.ts";
import { makeBetterAuth } from "./betterAuth.ts";
import { ensureInviteTable, insertInvite, inviteUrl, revokeInvite, selectInvites } from "./invites.ts";
import { CLEAR_INVITE_COOKIE, inviteTokenOf, settleSignUp, type SignUpScope } from "./signUp.ts";
import { countUsers, selectUsers, toUser, updateRole } from "./users.ts";

export interface AuthOptions {
  readonly databaseUrl: string;
  /** The site's public origin, e.g. `https://clips.example.com`. Invite links start with it. */
  readonly baseUrl: string;
  /** Signs session cookies. At least 32 random characters. */
  readonly secret: string;
  /** The site's Discord app, if it has one. */
  readonly discord?: { readonly clientId: string; readonly clientSecret: string } | undefined;
  /**
   * Called once for every account that was created (invited sign-ups and the
   * bootstrap admin), after it is committed. A failure is logged and does not
   * undo the account, so whatever this does must be safe to do again later.
   */
  readonly onUserCreated?: (user: User) => Effect.Effect<void, unknown>;
}

const message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const attempt = <A>(what: string, run: () => Promise<A>): Effect.Effect<A, AuthError> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new AuthError({ message: `${what}: ${message(cause)}` }),
  });

/**
 * Runs `body` while holding a Postgres advisory lock, so that two servers
 * starting at once do not both create the tables or both bootstrap an admin.
 * The lock belongs to one connection, which is held for the duration.
 */
const withLock = async <A>(pool: pg.Pool, body: () => Promise<A>): Promise<A> => {
  // Any fixed number works; it only has to be the same in every server.
  const key = 7_302_001;
  const client = await pool.connect();
  try {
    await client.query("select pg_advisory_lock($1)", [key]);
    try {
      return await body();
    } finally {
      await client.query("select pg_advisory_unlock($1)", [key]);
    }
  } finally {
    client.release();
  }
};

export const AuthLive = (options: AuthOptions): Layer.Layer<Auth, AuthError> =>
  Layer.effect(
    Auth,
    Effect.gen(function* () {
      const pool = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const created = new pg.Pool({ connectionString: options.databaseUrl });
          // Without a listener, an error on an idle connection (Postgres
          // restarting) is an unhandled 'error' event and stops the process.
          created.on("error", (cause) => console.error("auth: idle Postgres connection failed", cause));
          return created;
        }),
        (created) => Effect.promise(() => created.end()),
      );

      const scopes = new AsyncLocalStorage<SignUpScope>();
      const auth = makeBetterAuth({ pool, baseUrl: options.baseUrl, secret: options.secret, scopes, discord: options.discord });

      yield* attempt("creating the auth tables", () =>
        withLock(pool, async () => {
          const migrations = await getMigrations(auth.options);
          await migrations.runMigrations();
          await ensureInviteTable(pool);
        }),
      );

      /**
       * Closes a scope once the call that might have created a user is over:
       * settles the invite, then tells the application about the new user.
       * Never throws: by now the outcome of the sign-up is already decided.
       */
      const finish = async (scope: SignUpScope, succeeded: boolean): Promise<void> => {
        try {
          const created = await settleSignUp(pool, scope, succeeded);
          if (created && options.onUserCreated) await Effect.runPromise(options.onUserCreated(created));
        } catch (cause) {
          console.error("auth: finishing a sign-up failed", cause);
        }
      };

      const handler = (request: Request): Promise<Response> => {
        const scope: SignUpScope = {
          kind: "request",
          inviteToken: inviteTokenOf(request.headers),
        };
        // The cookie is for the return from Discord, and has its one try there.
        // Not before: the request that leaves for Discord carries it too.
        const returning = new URL(request.url).pathname.includes("/callback/");
        const fromCookie = returning && scope.inviteToken !== undefined && !request.headers.get(INVITE_HEADER);
        return scopes.run(scope, async () => {
          let succeeded = false;
          try {
            const response = await auth.handler(request);
            // Whether an account was made, not whether the answer was 200:
            // the return from Discord answers with a redirect either way.
            succeeded = scope.createdUser !== undefined;
            if (!fromCookie) return response;
            // The cookie's token has had its one try.
            const headers = new Headers(response.headers);
            headers.append("set-cookie", CLEAR_INVITE_COOKIE);
            return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
          } finally {
            await finish(scope, succeeded);
          }
        });
      };

      return {
        handler,
        signInOptions: { discord: options.discord !== undefined },

        userFromHeaders: (headers) =>
          attempt("reading the session", async () => {
            const session = await auth.api.getSession({ headers });
            return session ? toUser(session.user) : undefined;
          }),

        listUsers: attempt("listing users", () => selectUsers(pool)),

        setRole: (userId, role) =>
          attempt("setting a role", () => updateRole(pool, userId, role)).pipe(
            Effect.flatMap(
              (user): Effect.Effect<User, UserNotFound | LastAdmin> =>
                user === undefined
                  ? Effect.fail(new UserNotFound({ userId }))
                  : user === "last-admin"
                    ? Effect.fail(new LastAdmin({ userId }))
                    : Effect.succeed(user),
            ),
          ),

        listInvites: attempt("listing invites", () => selectInvites(pool)),

        createInvite: (input) =>
          attempt("creating an invite", async () => {
            const { invite, token } = await insertInvite(pool, input);
            return { invite, url: inviteUrl(options.baseUrl, token) };
          }),

        revokeInvite: (inviteId) =>
          attempt("revoking an invite", () => revokeInvite(pool, inviteId)).pipe(
            Effect.flatMap((revoked) => (revoked ? Effect.void : Effect.fail(new InviteNotFound({ inviteId })))),
          ),

        bootstrapAdmin: (input) =>
          attempt("creating the first admin", () =>
            withLock(pool, async () => {
              if ((await countUsers(pool)) > 0) return;
              const scope: SignUpScope = { kind: "bootstrap", role: "admin" };
              await scopes.run(scope, async () => {
                let succeeded = false;
                try {
                  await auth.api.signUpEmail({ body: input });
                  succeeded = true;
                } finally {
                  await finish(scope, succeeded);
                }
              });
            }),
          ),
      };
    }),
  );
