/**
 * Invites: the only way to get an account (besides the bootstrap admin).
 *
 * An invite is a row holding the hash of a random token. The raw token exists
 * only in the sign-up link handed to the admin who made the invite, so reading
 * the database (or a backup of it) does not let anyone sign up.
 *
 * Plain functions over a `pg` pool, so they can be tested without BetterAuth.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { type Invite, type Role, timestamp } from "@smash-clips/core";
import type pg from "pg";
import { toRole } from "./users.ts";

export const INVITE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/** 32 random bytes: far too many to guess, so a fast hash is enough to store it. */
export const newInviteToken = (): string => randomBytes(32).toString("base64url");

export const hashInviteToken = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

/** The link an admin sends: the web app's sign-up page reads `invite` from it. */
export const inviteUrl = (baseUrl: string, token: string): string =>
  `${baseUrl.replace(/\/+$/, "")}/signup?invite=${encodeURIComponent(token)}`;

/**
 * `claimed_at` is set the moment a sign-up takes the invite, before the user
 * exists; `used_by_user_id` is filled in once the account is really created.
 * User ids are stored as text with no foreign key: the claim is written
 * outside BetterAuth's sign-up transaction, where the user is not yet visible.
 */
export const ensureInviteTable = async (pool: pg.Pool): Promise<void> => {
  await pool.query(`
    create table if not exists invite (
      id text primary key,
      token_hash text not null unique,
      role text not null,
      created_by_user_id text not null,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      revoked_at timestamptz,
      claimed_at timestamptz,
      used_by_user_id text
    )
  `);
};

interface InviteRow {
  id: string;
  role: string;
  created_at: Date;
  expires_at: Date;
  used_by_user_id: string | null;
}

const COLUMNS = "id, role, created_at, expires_at, used_by_user_id";

const toInvite = (row: InviteRow): Invite => ({
  id: row.id,
  role: toRole(row.role),
  createdAt: timestamp(row.created_at),
  expiresAt: timestamp(row.expires_at),
  ...(row.used_by_user_id === null ? {} : { usedByUserId: row.used_by_user_id }),
});

export const insertInvite = async (
  pool: pg.Pool,
  input: { role: Role; createdByUserId: string; now?: Date },
): Promise<{ invite: Invite; token: string }> => {
  const token = newInviteToken();
  const now = input.now ?? new Date();
  const result = await pool.query<InviteRow>(
    `insert into invite (id, token_hash, role, created_by_user_id, created_at, expires_at)
     values ($1, $2, $3, $4, $5, $6) returning ${COLUMNS}`,
    [
      randomUUID(),
      hashInviteToken(token),
      input.role,
      input.createdByUserId,
      now,
      new Date(now.getTime() + INVITE_LIFETIME_MS),
    ],
  );
  return { invite: toInvite(result.rows[0]!), token };
};

/**
 * An invite is free to take when nobody has claimed it, or when a claim was
 * abandoned: taken for a sign-up that never finished (the server stopped in
 * between) and still has no user after a while. Without the second case such
 * an invite could never be used or revoked again.
 */
const UNCLAIMED = "(claimed_at is null or (used_by_user_id is null and claimed_at < now() - interval '10 minutes'))";

/**
 * Takes the invite for one sign-up. A single UPDATE, so of two sign-ups racing
 * with the same token Postgres lets exactly one find it free.
 * Returns undefined when the token is unknown, used, expired or revoked.
 */
export const claimInvite = async (
  pool: pg.Pool,
  token: string,
): Promise<{ inviteId: string; role: Role } | undefined> => {
  const result = await pool.query<{ id: string; role: string }>(
    `update invite set claimed_at = now()
     where token_hash = $1 and ${UNCLAIMED} and revoked_at is null and expires_at > now()
     returning id, role`,
    [hashInviteToken(token)],
  );
  const row = result.rows[0];
  return row ? { inviteId: row.id, role: toRole(row.role) } : undefined;
};

/** Gives a claimed invite back when the sign-up it was claimed for failed. */
export const releaseInvite = async (pool: pg.Pool, inviteId: string): Promise<void> => {
  await pool.query(
    "update invite set claimed_at = null where id = $1 and used_by_user_id is null",
    [inviteId],
  );
};

export const markInviteUsed = async (pool: pg.Pool, inviteId: string, userId: string): Promise<void> => {
  await pool.query("update invite set used_by_user_id = $2 where id = $1", [inviteId, userId]);
};

/** Every invite that was not revoked, newest first. Used and expired ones are included. */
export const selectInvites = async (pool: pg.Pool): Promise<ReadonlyArray<Invite>> => {
  const result = await pool.query<InviteRow>(
    `select ${COLUMNS} from invite where revoked_at is null order by created_at desc, id`,
  );
  return result.rows.map(toInvite);
};

/**
 * Revokes an invite nobody has taken yet. False when there is no such invite:
 * unknown id, already revoked, or already used (the account exists; revoking
 * the invite would not undo it).
 */
export const revokeInvite = async (pool: pg.Pool, inviteId: string): Promise<boolean> => {
  const result = await pool.query(
    `update invite set revoked_at = now() where id = $1 and revoked_at is null and ${UNCLAIMED}`,
    [inviteId],
  );
  return (result.rowCount ?? 0) > 0;
};
