/**
 * Accounts against a real Postgres, driven the way a browser drives them:
 * `Request` objects into BetterAuth's handler, cookies carried by hand.
 */
import { INVITE_HEADER, type Role, type User } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { AuthLive, type AuthOptions } from "../src/auth/index.ts";
import { hashInviteToken } from "../src/auth/invites.ts";
import { Auth, type AuthShape } from "../src/services/Auth.ts";
import { freshDatabase } from "../src/testing/postgres.ts";

const BASE_URL = "https://clips.test";
const PASSWORD = "correct horse battery";

const cleanups: Array<() => Promise<unknown>> = [];
afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

/** A started `Auth` on its own empty database, plus a direct connection to look inside. */
const start = async (extra: Partial<AuthOptions> = {}) => {
  const { url } = freshDatabase();
  const runtime = ManagedRuntime.make(
    AuthLive({ databaseUrl: url, baseUrl: BASE_URL, secret: "test-secret-".padEnd(40, "x"), ...extra }),
  );
  const db = new pg.Pool({ connectionString: url, max: 2 });
  cleanups.push(() => db.end(), () => runtime.dispose());
  const run = <A, E>(use: (auth: AuthShape) => Effect.Effect<A, E>): Promise<A> =>
    runtime.runPromise(Auth.use(use));
  const auth = await run((service) => Effect.succeed(service));

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    auth.handler(
      new Request(`${BASE_URL}/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );

  /** A fresh invite's raw token, as the sign-up page would read it from the link. */
  const invite = async (role: Role = "member") => {
    const created = await run((service) => service.createInvite({ role, createdByUserId: "some-admin" }));
    const token = new URL(created.url).searchParams.get("invite")!;
    return { ...created, token };
  };

  const signUp = (email: string, token: string | undefined, more: Record<string, unknown> = {}) =>
    post(
      "/sign-up/email",
      { name: "Someone", email, password: PASSWORD, ...more },
      token === undefined ? {} : { [INVITE_HEADER]: token },
    );

  const currentUser = (cookie: string | undefined) =>
    run((service) => service.userFromHeaders(new Headers(cookie === undefined ? {} : { cookie })));

  const emails = async () =>
    (await db.query<{ email: string }>('select email from "user" order by email')).rows.map((row) => row.email);

  return { auth, run, db, post, invite, signUp, currentUser, emails };
};

/** What a browser would send back after this response: `name=value; name=value`. */
const cookieOf = (response: Response): string =>
  response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0]!)
    .join("; ");

describe("sign-up is invite-only", () => {
  it("refuses a sign-up with no invite, or with a made-up one", async () => {
    const t = await start();
    const none = await t.signUp("a@example.com", undefined);
    const madeUp = await t.signUp("a@example.com", "not-a-real-token");
    expect(none.status).toBe(403);
    expect(((await none.json()) as { code: string }).code).toBe("INVITE_REQUIRED");
    expect(madeUp.status).toBe(403);
    expect(((await madeUp.json()) as { code: string }).code).toBe("INVITE_INVALID");
    expect(await t.emails()).toEqual([]);
  });

  it("creates the account with the invite's role and signs it in", async () => {
    const t = await start();
    const guest = await t.invite("guest");
    const admin = await t.invite("admin");

    const response = await t.signUp("guest@example.com", guest.token);
    expect(response.status).toBe(200);
    const user = await t.currentUser(cookieOf(response));
    expect(user).toMatchObject({ name: "Someone", email: "guest@example.com", role: "guest" });
    expect(user).not.toHaveProperty("playerId");

    const second = await t.signUp("admin@example.com", admin.token);
    expect((await t.currentUser(cookieOf(second)))?.role).toBe("admin");

    // The invite now says who used it.
    const invites = await t.run((service) => service.listInvites);
    expect(invites.find((each) => each.id === guest.invite.id)?.usedByUserId).toBe(user!.id);
  });

  it("does not let the request choose its own role", async () => {
    const t = await start();
    const { token } = await t.invite("member");
    // BetterAuth ignores the extra field; the role still comes from the invite.
    expect((await t.signUp("sneaky@example.com", token, { role: "admin" })).status).toBe(200);
    const roles = (await t.db.query<{ role: string }>('select role from "user"')).rows.map((row) => row.role);
    expect(roles).toEqual(["member"]);
  });

  it("refuses an invite that was already used", async () => {
    const t = await start();
    const { token } = await t.invite();
    expect((await t.signUp("first@example.com", token)).status).toBe(200);
    expect((await t.signUp("second@example.com", token)).status).toBe(403);
    expect(await t.emails()).toEqual(["first@example.com"]);
  });

  it("lets only one of several simultaneous sign-ups use the same invite", async () => {
    const t = await start();
    const { token } = await t.invite();
    const responses = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => t.signUp(`racer${n}@example.com`, token)),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([200, 403, 403, 403, 403]);
    expect(await t.emails()).toHaveLength(1);
  });

  it("refuses an expired invite", async () => {
    const t = await start();
    const { token, invite } = await t.invite();
    // Seven days, to the second.
    expect(Date.parse(invite.expiresAt) - Date.parse(invite.createdAt)).toBe(7 * 24 * 60 * 60 * 1000);
    await t.db.query("update invite set expires_at = now() - interval '1 second' where id = $1", [invite.id]);
    expect((await t.signUp("late@example.com", token)).status).toBe(403);
    expect(await t.emails()).toEqual([]);
  });

  it("refuses a revoked invite, and revoking an unknown one fails", async () => {
    const t = await start();
    const { token, invite } = await t.invite();
    await t.run((service) => service.revokeInvite(invite.id));
    expect((await t.signUp("revoked@example.com", token)).status).toBe(403);
    expect(await t.emails()).toEqual([]);
    expect(await t.run((service) => service.listInvites)).toEqual([]);

    const error = await t.run((service) => Effect.flip(service.revokeInvite("no-such-invite")));
    expect(error).toMatchObject({ _tag: "InviteNotFound", inviteId: "no-such-invite" });
  });

  it("frees an invite whose sign-up never finished, so it can be used or revoked again", async () => {
    const t = await start();
    const { token, invite } = await t.invite();
    // As if the server had stopped between taking the invite and creating the user.
    await t.db.query("update invite set claimed_at = now() where id = $1", [invite.id]);
    // Still held for a while: a sign-up may be in progress.
    expect((await t.signUp("early@example.com", token)).status).toBe(403);
    await t.db.query("update invite set claimed_at = now() - interval '11 minutes' where id = $1", [invite.id]);
    expect((await t.signUp("late@example.com", token)).status).toBe(200);
    // Used for real now: it stays used.
    await t.db.query("update invite set claimed_at = now() - interval '11 minutes' where id = $1", [invite.id]);
    expect((await t.signUp("third@example.com", token)).status).toBe(403);
    expect(await t.emails()).toEqual(["late@example.com"]);
  });

  it("keeps the invite usable when the sign-up it was claimed for fails", async () => {
    const t = await start();
    // Make Postgres reject one particular user, after the invite was claimed.
    await t.db.query(`
      create function reject_boom() returns trigger language plpgsql as $$
      begin
        if new.email = 'boom@example.com' then raise exception 'boom'; end if;
        return new;
      end $$;
      create trigger reject_boom before insert on "user" for each row execute function reject_boom();
    `);
    const { token } = await t.invite();
    const failed = await t.signUp("boom@example.com", token);
    expect(failed.ok).toBe(false);
    expect((await t.signUp("fine@example.com", token)).status).toBe(200);
    expect(await t.emails()).toEqual(["fine@example.com"]);
  });

  it("returns the link once and stores only a hash of the token", async () => {
    const t = await start();
    const { token, url, invite } = await t.invite();
    expect(url).toBe(`${BASE_URL}/signup?invite=${token}`);
    expect(token.length).toBeGreaterThanOrEqual(40);
    expect(JSON.stringify(invite)).not.toContain(token);
    expect(JSON.stringify(await t.run((service) => service.listInvites))).not.toContain(token);

    const stored = (await t.db.query<{ row: string }>("select row_to_json(invite)::text as row from invite")).rows;
    expect(stored).toHaveLength(1);
    expect(stored[0]!.row).not.toContain(token);
    expect(stored[0]!.row).toContain(hashInviteToken(token));
  });

  it("tells the application about each new user", async () => {
    const seen: Array<User> = [];
    const t = await start({ onUserCreated: (user) => Effect.sync(() => void seen.push(user)) });
    await t.signUp("nobody@example.com", undefined);
    expect(seen).toEqual([]);
    const { token } = await t.invite("member");
    await t.signUp("new@example.com", token);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ email: "new@example.com", role: "member" });
    expect(seen[0]).toEqual((await t.run((service) => service.listUsers))[0]);
  });
});

describe("sessions", () => {
  it("signs in with a cookie that identifies the user, until sign-out", async () => {
    const t = await start();
    const { token } = await t.invite("member");
    await t.signUp("member@example.com", token);

    const signIn = await t.post("/sign-in/email", { email: "member@example.com", password: PASSWORD });
    expect(signIn.status).toBe(200);
    const cookie = cookieOf(signIn);
    expect(cookie).not.toBe("");
    expect(await t.currentUser(cookie)).toMatchObject({ email: "member@example.com", role: "member" });

    // A browser sends Origin on a POST; BetterAuth requires it once there is a cookie.
    const signOut = await t.post("/sign-out", {}, { cookie, origin: BASE_URL });
    expect(signOut.status).toBe(200);
    expect(await t.currentUser(cookie)).toBeUndefined();
  });

  it("refuses a wrong password and an unknown email", async () => {
    const t = await start();
    const { token } = await t.invite();
    await t.signUp("member@example.com", token);
    const wrong = await t.post("/sign-in/email", { email: "member@example.com", password: "wrong password" });
    expect(wrong.status).toBe(401);
    expect(cookieOf(wrong)).toBe("");
    const unknown = await t.post("/sign-in/email", { email: "who@example.com", password: PASSWORD });
    expect(unknown.status).toBe(401);
  });

  it("finds no user without a cookie or with a garbage one", async () => {
    const t = await start();
    const { token } = await t.invite();
    const cookie = cookieOf(await t.signUp("member@example.com", token));
    const name = cookie.split("=")[0]!;
    expect(await t.currentUser(undefined)).toBeUndefined();
    expect(await t.currentUser("unrelated=1")).toBeUndefined();
    expect(await t.currentUser(`${name}=garbage.garbage`)).toBeUndefined();
    // A real cookie with its signature changed.
    expect(await t.currentUser(`${cookie.slice(0, -6)}AAAAAA`)).toBeUndefined();
    expect(await t.currentUser(cookie)).toBeDefined();
  });
});

describe("roles", () => {
  it("setRole changes what the session's user is, and lists reflect it", async () => {
    const t = await start();
    const { token } = await t.invite("member");
    const cookie = cookieOf(await t.signUp("member@example.com", token));
    const before = (await t.currentUser(cookie))!;
    expect(before.role).toBe("member");

    const updated = await t.run((service) => service.setRole(before.id, "admin"));
    expect(updated).toEqual({ ...before, role: "admin" });
    expect(await t.currentUser(cookie)).toEqual({ ...before, role: "admin" });
    expect(await t.run((service) => service.listUsers)).toEqual([{ ...before, role: "admin" }]);
  });

  it("never leaves the site without an admin, even when two admins demote each other at once", async () => {
    const t = await start();
    const ids: Array<string> = [];
    for (const email of ["a@example.com", "b@example.com"]) {
      const { token } = await t.invite("admin");
      ids.push((await t.currentUser(cookieOf(await t.signUp(email, token))))!.id);
    }
    const [a, b] = ids as [string, string];
    const results = await Promise.all([
      t.run((service) => Effect.result(service.setRole(a, "member"))),
      t.run((service) => Effect.result(service.setRole(b, "member"))),
    ]);
    const roles = (await t.run((service) => service.listUsers)).map((user) => user.role).sort();
    expect(roles).toEqual(["admin", "member"]);
    expect(results.filter((result) => result._tag === "Failure")).toHaveLength(1);

    // And the one admin left cannot be demoted at all.
    const last = (await t.run((service) => service.listUsers)).find((user) => user.role === "admin")!;
    expect(await t.run((service) => Effect.flip(service.setRole(last.id, "guest")))).toMatchObject({ _tag: "LastAdmin" });
  });

  it("setRole fails with UserNotFound for an unknown id", async () => {
    const t = await start();
    for (const userId of ["no-such-user", "00000000-0000-4000-8000-000000000000"]) {
      const error = await t.run((service) => Effect.flip(service.setRole(userId, "admin")));
      expect(error).toMatchObject({ _tag: "UserNotFound", userId });
    }
  });
});

describe("bootstrapAdmin", () => {
  const first = { email: "admin@example.com", password: PASSWORD, name: "First Admin" };

  it("creates an admin who can sign in when there are no users", async () => {
    const seen: Array<User> = [];
    const t = await start({ onUserCreated: (user) => Effect.sync(() => void seen.push(user)) });
    await t.run((service) => service.bootstrapAdmin(first));

    const users = await t.run((service) => service.listUsers);
    expect(users).toMatchObject([{ email: "admin@example.com", name: "First Admin", role: "admin" }]);
    expect(seen).toEqual(users);

    const signIn = await t.post("/sign-in/email", { email: first.email, password: first.password });
    expect((await t.currentUser(cookieOf(signIn)))?.role).toBe("admin");
  });

  it("does nothing when a user exists, also when called twice at once", async () => {
    const t = await start();
    await Promise.all([
      t.run((service) => service.bootstrapAdmin(first)),
      t.run((service) => service.bootstrapAdmin({ ...first, email: "other@example.com" })),
    ]);
    expect(await t.emails()).toHaveLength(1);
    await t.run((service) => service.bootstrapAdmin({ ...first, email: "third@example.com" }));
    expect(await t.emails()).toHaveLength(1);
  });

  it("starts on a database another server already prepared", async () => {
    const { url } = freshDatabase();
    const options = { databaseUrl: url, baseUrl: BASE_URL, secret: "test-secret-".padEnd(40, "x") };
    // Two servers starting together, then a restart.
    const runtimes = [ManagedRuntime.make(AuthLive(options)), ManagedRuntime.make(AuthLive(options))];
    cleanups.push(...runtimes.map((runtime) => () => runtime.dispose()));
    await Promise.all(runtimes.map((runtime) => runtime.runPromise(Auth.useSync((service) => service))));
    const again = ManagedRuntime.make(AuthLive(options));
    cleanups.push(() => again.dispose());
    await again.runPromise(Auth.use((service) => service.bootstrapAdmin(first)));
    expect(await again.runPromise(Auth.use((service) => service.listUsers))).toHaveLength(1);
  });
});
