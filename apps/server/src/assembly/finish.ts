/**
 * What to do with a night that has ended: wait for its last recording, then
 * assemble it, or delete it if it recorded nothing (DECISIONS.md D26, D27).
 *
 * The assembly workflow looks at the session, asks `afterLook`, and either
 * acts or waits and looks again. The waiting is the workflow engine's, so it
 * goes on across restarts; this file is only the decision, as plain
 * functions. It took over from the once-a-minute sweep of D27, and keeps
 * that sweep's rules:
 *
 * - while anything in the room is still being recorded, wait;
 * - once there are recordings and nothing is recording, look once more after
 *   a short pause (a recording that has just finished may not have been
 *   reported yet), then assemble;
 * - a night with no recordings is deleted on the second look that finds it
 *   empty, never on the first;
 * - files in the bucket that the log never heard of mean webhooks were lost:
 *   the session is left exactly as it is, for a person.
 */

/** What one look at an ended session found. */
export interface Look {
  /** `gone`: the read side has no such session (deleted, or not caught up yet). */
  readonly status: "gone" | "recording" | "assembling" | "ready";
  /** Recordings of the room that have not finished. 0 when the media server is gone. */
  readonly activeRecordings: number;
  /** `TrackRecorded` events so far. */
  readonly recordedTracks: number;
  /** Files under the room's raw prefix. Only counted when there are no recorded tracks and nothing recording. */
  readonly rawFiles: number;
}

/** What earlier looks found, carried from one to the next. */
export interface Waited {
  /** Looks so far, this one not included. */
  readonly looks: number;
  /** Looks in a row that found recordings and nothing recording. */
  readonly quiet: number;
  /** Looks in a row that found nothing at all. */
  readonly empty: number;
  /** Looks in a row that found no session. */
  readonly gone: number;
}

export const notWaitedYet: Waited = { looks: 0, quiet: 0, empty: 0, gone: 0 };

export interface WaitTimes {
  /** After a look that found recordings and nothing recording, before the look that assembles. 0 assembles at once. */
  readonly settleSeconds: number;
  /** Between looks while the room is still recording. */
  readonly recordingSeconds: number;
  /** Between the two looks that must both find a night empty before it is deleted. */
  readonly emptySeconds: number;
  /** Between looks for a session the read side does not have (yet). */
  readonly goneSeconds: number;
  /** A session still not there after this many looks is not coming. */
  readonly goneLooks: number;
  /** After this many looks the night is given up on and left for a person. */
  readonly maxLooks: number;
}

/**
 * Five seconds to settle, as the webhook handler waited; a minute between
 * the two empty looks, as the sweep waited. At fifteen seconds a look, 2000
 * looks is over eight hours of a room that never stops recording.
 */
export const defaultWaitTimes: WaitTimes = {
  settleSeconds: 5,
  recordingSeconds: 15,
  emptySeconds: 60,
  goneSeconds: 2,
  goneLooks: 3,
  maxLooks: 2000,
};

export type AfterLook =
  | { readonly _tag: "Assemble" }
  | { readonly _tag: "Delete" }
  /** Nothing to do: the session is not an ended, unassembled one. */
  | { readonly _tag: "Skip" }
  | { readonly _tag: "NeedsAttention"; readonly reason: string }
  | { readonly _tag: "Wait"; readonly seconds: number; readonly waited: Waited };

export const afterLook = (look: Look, waited: Waited, times: WaitTimes = defaultWaitTimes): AfterLook => {
  const looks = waited.looks + 1;
  const wait = (seconds: number, counts: Partial<Waited>): AfterLook =>
    looks >= times.maxLooks
      ? { _tag: "NeedsAttention", reason: `the session was still not ready to assemble after ${looks} looks` }
      : { _tag: "Wait", seconds, waited: { ...notWaitedYet, looks, ...counts } };

  if (look.status === "gone") {
    return waited.gone + 1 >= times.goneLooks ? { _tag: "Skip" } : wait(times.goneSeconds, { gone: waited.gone + 1 });
  }
  // Still open, or already assembled: not this workflow's to finish.
  if (look.status !== "assembling") return { _tag: "Skip" };
  if (look.activeRecordings > 0) return wait(times.recordingSeconds, {});
  if (look.recordedTracks > 0) {
    return waited.quiet >= 1 || times.settleSeconds <= 0 ? { _tag: "Assemble" } : wait(times.settleSeconds, { quiet: 1 });
  }
  // Files exist that the log never heard about: the webhooks for them were
  // lost. Deleting the session would orphan real recordings, so leave it.
  if (look.rawFiles > 0) {
    return {
      _tag: "NeedsAttention",
      reason: `the bucket holds ${look.rawFiles} recordings of this session that were never reported`,
    };
  }
  return waited.empty >= 1 ? { _tag: "Delete" } : wait(times.emptySeconds, { empty: 1 });
};

/** Where LiveKit writes a room's recordings (the room's name is the session's id). */
export const rawPrefix = (sessionId: string): string => `raw/${sessionId}/`;
