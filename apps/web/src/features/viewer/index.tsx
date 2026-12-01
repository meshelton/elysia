/**
 * The session viewer and clipper: watch a recorded session (the game with
 * the cameras over it, on one timeline), drop markers, and cut clips.
 *
 *   SessionView   loading, not found, not ready, or the viewer; fetches fresh links when a video's expire
 *   Viewer        the ready page: player, matches, markers, suggested clips, clipper, clips
 *   Suggestions   a clip suggested around each marker: preview it, make it in one click, or edit it first
 *   clock.ts      the one timeline every video follows (led by the game video, or by a timer where it has no picture)
 *   sync.ts, placement.ts, layouts.ts, suggestions.ts, clip.ts, matches.ts, recovery.ts, keyboard.ts, time.ts
 *                 the logic, as plain functions
 */
import { domPlayer } from "./player.ts";
import { SessionView } from "./SessionView.tsx";
import type { ViewerDeps } from "./Viewer.tsx";

const deps: ViewerDeps = { createPlayer: domPlayer, pollMs: 1000 };

export function SessionPage({ sessionId }: { sessionId: string }) {
  return <SessionView sessionId={sessionId} deps={deps} />;
}
