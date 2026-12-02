import "./admin.css";
import { moduleUis } from "../../modules/index.ts";
import { InvitesSection } from "./Invites.tsx";
import { PeopleSection } from "./People.tsx";
import { StorageSection } from "./Storage.tsx";

/**
 * The admin page: what is stored (with rename and delete), who has an
 * account, and the sign-up invites. The router only mounts it for admins, and
 * every call it makes is checked again by the server.
 *
 * Each section loads and fails on its own, so a problem with one does not
 * hide the others.
 */
export function AdminPage() {
  return (
    <div className="admin">
      <h1>Admin</h1>
      <StorageSection />
      <PeopleSection />
      <InvitesSection />
      {/* What the installed game modules add: who a nickname belongs to, and the like. */}
      {moduleUis.map((ui) => ui.AdminSections && <ui.AdminSections key={ui.id} />)}
    </div>
  );
}
