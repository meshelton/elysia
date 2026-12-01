import { type Invite, Role } from "@smash-clips/core";
import { useEffect, useRef, useState } from "react";
import { runSignedIn } from "../../app/signedIn.ts";
import { absoluteUrl, errorReason, formatDate, inviteState } from "./format.ts";

/**
 * Sign-up links: the list, a form to make one, and revoke for the open ones.
 *
 * A new invite's link is held only in this component's state. The server
 * never sends it again, so it is gone once the admin leaves the page.
 */
export function InvitesSection() {
  const [invites, setInvites] = useState<ReadonlyArray<Invite>>();
  const [error, setError] = useState<string>();
  const [role, setRole] = useState<Role>("member");
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string>();
  const [created, setCreated] = useState<{ invite: Invite; url: string }>();
  const [copied, setCopied] = useState<"yes" | "failed">();
  const linkInput = useRef<HTMLInputElement>(null);
  // Read once per render: states only need to be right to the minute.
  const now = new Date();

  useEffect(() => {
    let current = true;
    runSignedIn((api) => api.admin.listInvites()).then(
      (list) => current && setInvites(list),
      (cause) => current && setError(`Could not load the invites. ${errorReason(cause)}`),
    );
    return () => {
      current = false;
    };
  }, []);

  const create = async () => {
    setCreating(true);
    setError(undefined);
    try {
      const made = await runSignedIn((api) => api.admin.createInvite({ payload: { role } }));
      setCreated({ invite: made.invite, url: absoluteUrl(made.url, window.location.origin) });
      setCopied(undefined);
      setInvites((list) => [made.invite, ...(list ?? [])]);
    } catch (cause) {
      setError(`Could not make an invite. ${errorReason(cause)}`);
    } finally {
      setCreating(false);
    }
  };

  const copy = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.url);
      setCopied("yes");
    } catch {
      // No clipboard access (an insecure origin, or permission denied): select
      // the link so Ctrl+C works.
      linkInput.current?.select();
      setCopied("failed");
    }
  };

  const revoke = async (invite: Invite) => {
    setRevokingId(invite.id);
    setError(undefined);
    try {
      await runSignedIn((api) => api.admin.revokeInvite({ params: { inviteId: invite.id } }));
      setInvites((list) => list?.filter((each) => each.id !== invite.id));
      // A revoked invite's link is dead; do not leave it on screen to be copied.
      setCreated((shown) => (shown?.invite.id === invite.id ? undefined : shown));
    } catch (cause) {
      setError(`Could not revoke the invite. ${errorReason(cause)}`);
    } finally {
      setRevokingId(undefined);
    }
  };

  return (
    <section className="admin-section" aria-labelledby="admin-invites">
      <h2 id="admin-invites">Invites</h2>
      {error && (
        <p className="admin-error" role="alert">
          {error}
        </p>
      )}

      <form
        className="admin-inline"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <label className="admin-inline">
          Role for the new invite
          <select value={role} onChange={(event) => setRole(event.target.value as Role)}>
            {Role.literals.map((each) => (
              <option key={each} value={each}>
                {each}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" className="primary" disabled={creating}>
          {creating ? "Making…" : "Make invite"}
        </button>
      </form>

      {created && (
        <div className="admin-new-invite" role="status">
          <label className="admin-field">
            Invite link ({created.invite.role})
            <input
              ref={linkInput}
              readOnly
              value={created.url}
              className="admin-link"
              onFocus={(event) => event.target.select()}
            />
          </label>
          <div className="admin-inline">
            <button type="button" onClick={() => void copy()}>
              Copy link
            </button>
            <button type="button" onClick={() => setCreated(undefined)}>
              Done
            </button>
            {copied === "yes" && <span className="admin-ok">Copied.</span>}
            {copied === "failed" && <span className="admin-muted">Could not copy. The link is selected: copy it by hand.</span>}
          </div>
          <p className="admin-muted admin-small">
            Copy it now. This link will not be shown again; if it is lost, revoke the invite and make a new one.
          </p>
        </div>
      )}

      {invites === undefined ? (
        !error && <p className="admin-muted">Loading…</p>
      ) : invites.length === 0 ? (
        <p className="admin-muted">No invites.</p>
      ) : (
        <table className="admin-table">
          <thead>
            <tr>
              <th scope="col">Role</th>
              <th scope="col">Created</th>
              <th scope="col">Expires</th>
              <th scope="col">State</th>
              <th scope="col">
                <span className="admin-sr">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {invites.map((invite) => {
              const state = inviteState(invite, now);
              return (
                <tr key={invite.id} data-state={state}>
                  <td>{invite.role}</td>
                  <td>
                    <time dateTime={invite.createdAt}>{formatDate(invite.createdAt)}</time>
                  </td>
                  <td>
                    <time dateTime={invite.expiresAt}>{formatDate(invite.expiresAt)}</time>
                  </td>
                  <td className={`admin-state admin-state-${state}`}>{state}</td>
                  <td>
                    {state === "open" && (
                      <button
                        type="button"
                        className="danger"
                        aria-label={`Revoke the ${invite.role} invite made ${formatDate(invite.createdAt)}`}
                        disabled={revokingId !== undefined}
                        onClick={() => void revoke(invite)}
                      >
                        Revoke
                      </button>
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
