/**
 * The route table: which page is at which address and who may open it.
 * Addresses come from `src/routes.ts`; nothing here writes a path by hand.
 *
 *   AuthProvider                      everything knows who is signed in
 *   ├─ login, signup                  open to all
 *   ├─ sharedClip                     open to all, without the signed-in layout
 *   └─ RequireUser → Layout           members and admins
 *      ├─ sessions, session, live, and the game modules' own pages
 *      └─ RequireAdmin → admin
 */
import { Link, Outlet, useParams, type RouteObject } from "react-router";
import { AdminPage } from "../features/admin/index.tsx";
import { LivePage } from "../features/live/index.tsx";
import { SharedClipPage } from "../features/share/index.tsx";
import { SessionPage } from "../features/viewer/index.tsx";
import { moduleUis } from "../modules/index.ts";
import { paths, patterns } from "../routes.ts";
import { AuthProvider } from "./auth.tsx";
import { Notice, RequireAdmin, RequireUser } from "./guards.tsx";
import { Layout } from "./Layout.tsx";
import { LoginPage } from "./LoginPage.tsx";
import { SessionsPage } from "./SessionsPage.tsx";
import { SignupPage } from "./SignupPage.tsx";

function Root() {
  return (
    <AuthProvider>
      <Outlet />
    </AuthProvider>
  );
}

// Feature pages take their id as a prop; these read it from the address.
// `key` gives each id a fresh page, so one session's state never leaks into the next.
function SessionRoute() {
  const { sessionId = "" } = useParams();
  return <SessionPage key={sessionId} sessionId={sessionId} />;
}

function SharedClipRoute() {
  const { clipId = "" } = useParams();
  return <SharedClipPage key={clipId} clipId={clipId} />;
}

function NotFoundPage() {
  return (
    <Notice title="Page not found">
      <p>
        There is nothing at this address. <Link to={paths.sessions}>Go to the sessions</Link>
      </p>
    </Notice>
  );
}

export const routes: RouteObject[] = [
  {
    element: <Root />,
    children: [
      { path: patterns.login, element: <LoginPage /> },
      { path: patterns.signup, element: <SignupPage /> },
      { path: patterns.sharedClip, element: <SharedClipRoute /> },
      {
        element: <RequireUser />,
        children: [
          {
            element: <Layout />,
            children: [
              { path: patterns.sessions, element: <SessionsPage /> },
              { path: patterns.session, element: <SessionRoute /> },
              { path: patterns.live, element: <LivePage /> },
              // Pages of the installed game modules (`src/modules/`), e.g. Smash stats.
              ...moduleUis.flatMap((ui) => (ui.pages ?? []).map(({ path, Page }) => ({ path, element: <Page /> }))),
              { element: <RequireAdmin />, children: [{ path: patterns.admin, element: <AdminPage /> }] },
            ],
          },
        ],
      },
      { path: "*", element: <NotFoundPage /> },
    ],
  },
];
