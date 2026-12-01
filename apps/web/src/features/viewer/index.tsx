/**
 * The session viewer and clipper: watch a recorded session (the game with
 * the cameras over it, on one timeline), drop markers, and cut clips.
 *
 *   SessionView   loading, not found, not ready, or the viewer
 *   Viewer        the ready page: player, markers, clipper, clips
 *   clock.ts      the one timeline every video follows
 *   sync.ts, placement.ts, clip.ts, keyboard.ts, time.ts   the logic, as plain functions
 */
import { domPlayer } from "./player.ts";
import { SessionView } from "./SessionView.tsx";
import type { ViewerDeps } from "./Viewer.tsx";

const deps: ViewerDeps = { createPlayer: domPlayer, pollMs: 1000 };

export function SessionPage({ sessionId }: { sessionId: string }) {
  return <SessionView sessionId={sessionId} deps={deps} />;
}
