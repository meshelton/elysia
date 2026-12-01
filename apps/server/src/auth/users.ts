/**
 * Users as the rest of the application sees them, read from BetterAuth's
 * `user` table. BetterAuth names its columns in camelCase, hence the quotes.
 */
import type { Role, User } from "@smash-clips/core";
import type pg from "pg";

const ROLES: ReadonlyArray<Role> = ["admin", "member", "guest"];

/** The role is stored as free text; refuse anything this code does not know. */
export const toRole = (value: unknown): Role => {
  const role = ROLES.find((known) => known === value);
  if (role === undefined) throw new Error(`unknown role: ${String(value)}`);
  return role;
};

/** Narrows a BetterAuth user (or a `user` row) to the shared `User` shape. */
export const toUser = (row: { id: unknown; name: unknown; email: unknown; role?: unknown }): User => ({
  id: String(row.id),
  name: String(row.name),
  email: String(row.email),
  role: toRole(row.role),
});

export const selectUsers = async (pool: pg.Pool): Promise<ReadonlyArray<User>> => {
  const result = await pool.query('select id, name, email, role from "user" order by "createdAt", id');
  return result.rows.map(toUser);
};

export const countUsers = async (pool: pg.Pool): Promise<number> => {
  const result = await pool.query<{ count: string }>('select count(*) as count from "user"');
  return Number(result.rows[0]!.count);
};

/**
 * Sets a user's role. Undefined when there is no such user. The id is compared
 * as text so that an id that is not even a UUID is "not found", not an error.
 */
export const updateRole = async (pool: pg.Pool, userId: string, role: Role): Promise<User | undefined> => {
  const result = await pool.query(
    'update "user" set role = $2, "updatedAt" = now() where id::text = $1 returning id, name, email, role',
    [userId, role],
  );
  const row = result.rows[0];
  return row ? toUser(row) : undefined;
};
