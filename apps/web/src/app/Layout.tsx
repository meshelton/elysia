/** The frame around every signed-in page: site name, navigation, who you are, sign-out. */
import { useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useSearchParams } from "react-router";
import { moduleUis } from "../modules/index.ts";
import { paths } from "../routes.ts";
import { useAuth } from "./auth.tsx";
import { discordError, hasDiscord, linkDiscord } from "./authClient.ts";
import { useSignInOptions } from "./signInOptions.ts";

/** Pages the installed game modules add (a stats page, say). */
const modulePages = moduleUis.flatMap((ui) => ui.pages ?? []);

export function Layout() {
  const { state, signOut } = useAuth();
  const [signOutError, setSignOutError] = useState<string>();
  const [signingOut, setSigningOut] = useState(false);
  const options = useSignInOptions();
  const location = useLocation();
  const [params] = useSearchParams();
  // Undefined until known; the button shows only for an account without Discord.
  const [linked, setLinked] = useState<boolean>();
  const [linkError, setLinkError] = useState<string | undefined>(() => discordError(params));
  const signedIn = state.status === "signedIn";
  useEffect(() => {
    if (!options.discord || !signedIn) return;
    let live = true;
    void hasDiscord().then((answer) => live && setLinked(answer));
    return () => {
      live = false;
    };
  }, [options.discord, signedIn]);
  // The layout only renders inside `RequireUser`, but the type does not know that.
  if (state.status !== "signedIn") return null;
  const { user } = state;

  const onSignOut = async () => {
    setSigningOut(true);
    setSignOutError(undefined);
    const result = await signOut();
    // On success the guard takes over and this component goes away.
    if (!result.ok) {
      setSignOutError(result.message);
      setSigningOut(false);
    }
  };

  const onLinkDiscord = async () => {
    setLinkError(undefined);
    const here = location.pathname;
    const result = await linkDiscord({ next: here, errorPage: here });
    if (!result.ok) setLinkError(result.message);
  };

  return (
    <div className="shell">
      <header className="topbar">
        <Link to={paths.sessions} className="brand">
          Smash Clips
        </Link>
        <nav aria-label="Main">
          <NavLink to={paths.sessions} end>
            Sessions
          </NavLink>
          <NavLink to={paths.live}>Live</NavLink>
          {modulePages.map((page) => (
            <NavLink key={page.path} to={page.path}>
              {page.label}
            </NavLink>
          ))}
          {user.role === "admin" && <NavLink to={paths.admin}>Admin</NavLink>}
        </nav>
        <div className="account">
          <span className="muted">{user.name}</span>
          {options.discord && linked === false && (
            <button type="button" onClick={() => void onLinkDiscord()}>
              Link Discord
            </button>
          )}
          <button type="button" onClick={() => void onSignOut()} disabled={signingOut}>
            Sign out
          </button>
        </div>
      </header>
      {linkError !== undefined && (
        <p role="alert" className="error">
          {linkError}
        </p>
      )}
      {signOutError !== undefined && (
        <p role="alert" className="error">
          {signOutError}
        </p>
      )}
      {/* The one main landmark for pages inside the layout: those pages use a div or section. */}
      <main>
        <Outlet />
      </main>
    </div>
  );
}
