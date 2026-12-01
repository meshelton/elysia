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
/**
 * Changes a role. Returns undefined for an unknown user, and "last-admin"
 * when the change would leave no admin.
 *
 * The admins' rows are locked first, so of two admins demoting each other at
 * the same moment the second waits, sees it is now the only one left, and is
 * refused.
 */
export const updateRole = async (
  pool: pg.Pool,
  userId: string,
  role: Role,
): Promise<User | "last-admin" | undefined> => {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const admins = await client.query<{ id: string }>(
      `select id::text as id from "user" where role = 'admin' order by id for update`,
    );
    const others = admins.rows.filter((row) => row.id !== userId).length;
    if (role !== "admin" && others === 0 && admins.rows.length > 0) {
      await client.query("rollback");
      return "last-admin";
    }
    const result = await client.query(
      'update "user" set role = $2, "updatedAt" = now() where id::text = $1 returning id, name, email, role',
      [userId, role],
    );
    await client.query("commit");
    const row = result.rows[0];
    return row ? toUser(row) : undefined;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};
