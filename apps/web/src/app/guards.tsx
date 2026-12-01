/** Who may see what. Each guard either renders the page (`<Outlet />`) or says why not. */
import type { ReactNode } from "react";
import { Navigate, Outlet, useLocation } from "react-router";
import { paths } from "../routes.ts";
import { useAuth } from "./auth.tsx";
import { loginPathWithNext } from "./format.ts";

/** A page-sized message for the moments there is no page to show. */
export function Notice({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <section className="notice">
      <h1>{title}</h1>
      {children}
    </section>
  );
}

/** Signed-in members and admins only. Everyone else goes to sign-in and comes back here afterwards. */
export function RequireUser() {
  const { state, refresh, signOut } = useAuth();
  const location = useLocation();

  switch (state.status) {
    case "loading":
      return (
        <Notice title="Smash Clips">
          <p role="status">Loading…</p>
        </Notice>
      );
    case "signedOut": {
      const to = state.byChoice
        ? paths.login
        : loginPathWithNext(paths.login, location.pathname + location.search + location.hash);
      return <Navigate to={to} replace />;
    }
    case "noAccess":
      return (
        <Notice title="Not allowed">
          <p>This account can join a live room but cannot open the archive. Ask an admin for a member invite.</p>
          <button type="button" onClick={() => void signOut()}>
            Sign out
          </button>
        </Notice>
      );
    case "error":
      return (
        <Notice title="Smash Clips">
          <p role="alert" className="error">
            {state.message}
          </p>
          <button type="button" onClick={() => void refresh()}>
            Try again
          </button>
        </Notice>
      );
    case "signedIn":
      return <Outlet />;
  }
}

/** Inside `RequireUser`: admins get the page, members are told plainly. The API enforces this too. */
export function RequireAdmin() {
  const { state } = useAuth();
  if (state.status === "signedIn" && state.user.role === "admin") return <Outlet />;
  return (
    <section>
      <h1>Not allowed</h1>
      <p>This page is for admins.</p>
    </section>
  );
}
