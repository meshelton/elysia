/**
 * The decisions of "make an ended match watchable", as plain functions: which
 * clips a match gets, what they are called, and their ids.
 *
 * Nothing here knows a game: the moments come from the session's game module
 * as highlights (for Smash, every KO), and the layouts from the core.
 */
import {
  highlightSuggestions,
  layoutPresets,
  Id,
  type AssembledTrack,
  type ClipLayout,
  type Highlight,
} from "@smash-clips/core";
import { createHash } from "node:crypto";
import { MAX_CLIP_SECONDS } from "../domain/clip.ts";

/**
 * The id of a clip the match's workflow makes: always the same for the same
 * match and part, so asking for it again (a step done twice, a run
 * restarted) lands on the same clip and makes no second one.
 */
export const clipIdFor = (matchId: string, part: string): Id => {
  const bytes = createHash("sha256").update(`match-watchable/${matchId}/${part}`).digest().subarray(0, 16);
  // Shaped as a name-based UUID (version 5, RFC variant).
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return Id.make(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`);
};

/** A clip to ask for. */
export interface PlannedClip {
  readonly clipId: Id;
  readonly title: string;
  readonly start: number;
  readonly end: number;
  readonly layout: ClipLayout;
}

/** A stretch of a session's timeline, in seconds. */
export interface TimeRange {
  readonly from: number;
  readonly to: number;
}

const clock = (seconds: number): string => {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
};

/**
 * The whole match as one clip: the game with the cameras along the bottom
 * and every sound. Undefined when the session has nothing to show, or the
 * range is empty. A clip may be at most `MAX_CLIP_SECONDS` long, so a longer
 * match is cut off there.
 */
export const matchClip = (
  matchId: string,
  range: TimeRange,
  session: { readonly duration: number; readonly tracks: ReadonlyArray<AssembledTrack> },
): PlannedClip | undefined => {
  const layout = layoutPresets(session.tracks)[0]?.layout;
  const start = Math.max(0, range.from);
  const end = Math.min(session.duration, range.to, start + MAX_CLIP_SECONDS);
  if (layout === undefined || end - start < 1) return undefined;
  return { clipId: clipIdFor(matchId, "match"), title: `Match at ${clock(start)}`, start, end, layout };
};

/**
 * One clip per highlight that falls inside the match, earliest first, at
 * most `limit` of them. Each is the suggestion the session page would offer
 * for that moment (`highlightSuggestions`): the same window and layout.
 */
export const highlightClips = (
  matchId: string,
  range: TimeRange,
  session: { readonly duration: number; readonly tracks: ReadonlyArray<AssembledTrack> },
  highlights: ReadonlyArray<Highlight>,
  limit: number,
): ReadonlyArray<PlannedClip> =>
  highlightSuggestions({
    duration: session.duration,
    tracks: session.tracks,
    markers: [],
    moduleHighlights: highlights.filter((highlight) => highlight.at >= range.from && highlight.at <= range.to),
  })
    .slice(0, Math.max(0, limit))
    .map((suggestion) => ({
      // The moment to the millisecond: stable however many highlights come before it.
      clipId: clipIdFor(matchId, `highlight/${Math.round(suggestion.at * 1000)}`),
      title: `${suggestion.label} (${clock(suggestion.at)})`.slice(0, 100),
      start: suggestion.start,
      end: suggestion.end,
      layout: suggestion.layout,
    }));

/**
 * How long to wait before the next look at a match whose night is still
 * going, when the relay's live pieces did not cover it yet: the piece that
 * holds a match's last seconds reaches the bucket a few seconds after "End
 * match", so the first looks come quickly and then slow down, to the usual
 * wait (`waitSeconds`) at most. `look` counts these looks from 0. The cut
 * then appears seconds after the match ended, and a night whose pieces never
 * cover a match (the recorder died) costs a handful of looks, not one every
 * few seconds all night.
 */
export const LIVE_LOOK_SECONDS = [2, 3, 5, 10, 20, 40, 80] as const;

export const liveWaitSeconds = (look: number, waitSeconds: number): number =>
  Math.min(waitSeconds, LIVE_LOOK_SECONDS[Math.max(0, Math.floor(look))] ?? waitSeconds);

/** The cut's stretch of the session's timeline: the match's own, as the cut was made from it. */
export const cutRange = (match: { readonly startedAt: number; readonly endedAt?: number | undefined }): TimeRange | undefined =>
  match.endedAt === undefined || !(match.endedAt > match.startedAt) ? undefined : { from: Math.max(0, match.startedAt), to: match.endedAt };
