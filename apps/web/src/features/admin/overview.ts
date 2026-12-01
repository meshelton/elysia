/**
 * Changes to the storage overview, applied to the copy the page holds so a
 * rename or delete shows at once. Each returns a new overview and leaves the
 * old one untouched.
 *
 * Sizes are not recomputed here: only the server knows what a delete freed,
 * so the page fetches a fresh overview after one.
 */
import type { AdminOverview } from "@smash-clips/core";
import { formatBytes } from "./format.ts";

export type OverviewSession = AdminOverview["sessions"][number];
export type OverviewClip = OverviewSession["clips"][number];

export const countClips = (overview: AdminOverview): number =>
  overview.sessions.reduce((count, session) => count + session.clips.length, 0);

export const renameSessionIn = (overview: AdminOverview, sessionId: string, title: string): AdminOverview => ({
  ...overview,
  sessions: overview.sessions.map((session) => (session.id === sessionId ? { ...session, title } : session)),
});

export const renameClipIn = (overview: AdminOverview, clipId: string, title: string): AdminOverview => ({
  ...overview,
  sessions: overview.sessions.map((session) => ({
    ...session,
    clips: session.clips.map((clip) => (clip.id === clipId ? { ...clip, title } : clip)),
  })),
});

export const removeSessionFrom = (overview: AdminOverview, sessionId: string): AdminOverview => ({
  ...overview,
  sessions: overview.sessions.filter((session) => session.id !== sessionId),
});

export const removeClipFrom = (overview: AdminOverview, clipId: string): AdminOverview => ({
  ...overview,
  sessions: overview.sessions.map((session) => ({
    ...session,
    clips: session.clips.filter((clip) => clip.id !== clipId),
  })),
});

/** What the confirmation says before a session is deleted: what goes, and how many clips go with it. */
export const sessionDeleteWarning = (session: OverviewSession): string => {
  const count = session.clips.length;
  const clips =
    count === 0
      ? "It has no clips."
      : `${count === 1 ? "Its 1 clip is" : `All ${count} of its clips are`} deleted with it, and clip share links will stop working.`;
  return `This removes its recordings and previews (${formatBytes(session.sizeBytes)}). ${clips} This cannot be undone.`;
};
