/**
 * Keeping several videos on one timeline.
 *
 * Every track has an `offset`: the session time at which its own time zero
 * sits. So a track's own time is the session time minus its offset. The game
 * video on screen is the leader (the browser plays it and its audio); each
 * camera follows it.
 */

/** Where a track's own playhead should be for a moment on the session's timeline. */
export const mediaTime = (sessionTime: number, offset: number): number => sessionTime - offset;

/** The moment on the session's timeline that a track's own playhead is showing. */
export const sessionTime = (trackTime: number, offset: number): number => trackTime + offset;

/**
 * How far a camera may wander from where it should be before it is pulled
 * back. Seeking a video makes it stutter, so small drift is left alone.
 */
export const DRIFT_TOLERANCE = 0.3;

export interface FollowerState {
  readonly time: number;
  /** Unknown until the video's metadata has loaded. */
  readonly duration: number | undefined;
  readonly paused: boolean;
}

export interface SyncDecision {
  /** False when the camera has no picture for this moment (before its start or after its end). */
  readonly visible: boolean;
  /** Set when the camera must jump to this time (its own time, not the session's). */
  readonly seekTo: number | undefined;
  /** Set when the camera's play state must change to match the leader. */
  readonly set: "play" | "pause" | undefined;
}

/**
 * What to do with one camera so it shows `target` (its own time).
 * `force` is for moments the leader jumped (seek, play, pause), when the
 * camera should land exactly instead of waiting to drift past the tolerance.
 */
export const decideSync = (input: {
  readonly target: number;
  readonly follower: FollowerState;
  readonly leaderPaused: boolean;
  readonly force: boolean;
}): SyncDecision => {
  const { target, follower, leaderPaused, force } = input;
  const inRange = target >= 0 && (follower.duration === undefined || target <= follower.duration);
  if (!inRange) {
    return { visible: false, seekTo: undefined, set: follower.paused ? undefined : "pause" };
  }
  const drifted = Math.abs(follower.time - target) > DRIFT_TOLERANCE;
  return {
    visible: true,
    seekTo: force || drifted ? target : undefined,
    set: follower.paused === leaderPaused ? undefined : leaderPaused ? "pause" : "play",
  };
};
