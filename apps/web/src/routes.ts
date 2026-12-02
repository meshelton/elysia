/**
 * Every page's address, in one place. The shell (`src/app/`) owns the router
 * and mounts each feature's page component at its path:
 *
 *   sessions      -> src/app/        SessionsPage
 *   session       -> src/features/viewer/   SessionPage({ sessionId })
 *   sharedClip    -> src/features/share/    SharedClipPage({ clipId })   no sign-in
 *   live          -> src/features/live/     LivePage()                   the live room
 *   admin         -> src/features/admin/    AdminPage()                  admins only
 *   login, signup -> src/app/
 *
 * A game module's own pages are listed by the module (`src/modules/`), under
 * its own prefix, e.g. `/smash/stats`.
 */
export const paths = {
  sessions: "/",
  session: (sessionId: string) => `/sessions/${sessionId}`,
  /** The share link for a clip. Works without signing in when the clip is public. */
  sharedClip: (clipId: string) => `/c/${clipId}`,
  /** The live room: join with camera and mic, publish game feeds, "Clip that!". */
  live: "/live",
  admin: "/admin",
  login: "/login",
  /** `token` is the one-time invite token from the invite link. */
  signup: (token: string) => `/signup?invite=${encodeURIComponent(token)}`,
} as const;

export const patterns = {
  sessions: "/",
  session: "/sessions/:sessionId",
  sharedClip: "/c/:clipId",
  live: "/live",
  admin: "/admin",
  login: "/login",
  signup: "/signup",
} as const;
