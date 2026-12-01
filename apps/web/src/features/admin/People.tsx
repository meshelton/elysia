import { Role, type User } from "@smash-clips/core";
import { useEffect, useId, useState } from "react";
import { runSignedIn } from "../../app/signedIn.ts";
import { errorReason } from "./format.ts";

/**
 * True when this row's role must stay as it is: an admin cannot take their
 * own admin role away, or the site could be left with nobody able to give it
 * back. The server refuses it as well; this only saves the round trip.
 */
export const isOwnAdminRow = (user: User, me: User | undefined): boolean =>
  me !== undefined && user.id === me.id && user.role === "admin";

/** Everyone with an account, and a control to change each person's role. */
export function PeopleSection() {
  const [users, setUsers] = useState<ReadonlyArray<User>>();
  const [me, setMe] = useState<User>();
  const [error, setError] = useState<string>();
  /** The user whose role change is on its way to the server. */
  const [savingId, setSavingId] = useState<string>();
  const ownNoteId = useId();

  useEffect(() => {
    let current = true;
    Promise.all([runSignedIn((api) => api.admin.listUsers()), runSignedIn((api) => api.account.me())]).then(
      ([list, self]) => {
        if (!current) return;
        setUsers(list);
        setMe(self);
      },
      (cause) => current && setError(`Could not load the people. ${errorReason(cause)}`),
    );
    return () => {
      current = false;
    };
  }, []);

  const setRole = async (user: User, role: Role) => {
    setSavingId(user.id);
    setError(undefined);
    try {
      const updated = await runSignedIn((api) => api.admin.setRole({ params: { userId: user.id }, payload: { role } }));
      setUsers((list) => list?.map((each) => (each.id === updated.id ? updated : each)));
    } catch (cause) {
      // The select is driven by `users`, which was not touched, so it shows the old role again.
      setError(
        `Could not change ${user.name}'s role. ${errorReason(cause, "The server refused it. You cannot remove your own admin role.")}`,
      );
    } finally {
      setSavingId(undefined);
    }
  };

  return (
    <section className="admin-section" aria-labelledby="admin-people">
      <h2 id="admin-people">People</h2>
      {error && (
        <p className="admin-error" role="alert">
          {error}
        </p>
      )}
      {users === undefined ? (
        !error && <p className="admin-muted">Loading…</p>
      ) : (
        <table className="admin-table">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Email</th>
              <th scope="col">Role</th>
            </tr>
          </thead>
          <tbody>
            {users.map((user) => {
              const own = isOwnAdminRow(user, me);
              return (
                <tr key={user.id}>
                  <th scope="row">
                    {user.name}
                    {user.id === me?.id && <span className="admin-muted"> (you)</span>}
                  </th>
                  <td>{user.email}</td>
                  <td>
                    <select
                      aria-label={`Role for ${user.name}`}
                      aria-describedby={own ? ownNoteId : undefined}
                      value={user.role}
                      disabled={own || savingId !== undefined}
                      onChange={(event) => void setRole(user, event.target.value as Role)}
                    >
                      {Role.literals.map((role) => (
                        <option key={role} value={role}>
                          {role}
                        </option>
                      ))}
                    </select>
                    {own && (
                      <div id={ownNoteId} className="admin-muted admin-small">
                        You cannot change your own admin role.
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
