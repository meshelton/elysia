/** Events on a clip's stream, written only by the Clip entity. */
import * as Schema from "effect/Schema";
import { Id } from "../ids.ts";
import { MediaKey, Seconds, Timestamp, Title } from "./common.ts";
import { defineEvent } from "./define.ts";

/**
 * Where one camera sits over the game picture, in fractions of the frame:
 * `x` and `y` are the top-left corner (0 = left or top edge), `w` the width.
 * A camera may hang partly off the frame, hence the negative lower bound.
 */
export const CamPlacement = Schema.Struct({
  trackId: Id,
  x: Schema.Finite.check(Schema.isBetween({ minimum: -1, maximum: 1 })),
  y: Schema.Finite.check(Schema.isBetween({ minimum: -1, maximum: 1 })),
  w: Schema.Finite.check(Schema.isBetween({ minimum: 0.02, maximum: 1 })),
});
export type CamPlacement = typeof CamPlacement.Type;

/**
 * What a clip is made of. `cams` are the boxes drawn over the frame: cameras,
 * and for multi-feed layouts other game feeds too (side by side is two game
 * feeds as boxes with no main picture; picture in picture is a main picture
 * with another game feed as a small box).
 */
export const ClipLayout = Schema.Struct({
  /** The game track to show, or absent for a cameras-only clip. */
  gameTrackId: Schema.optionalKey(Id),
  cams: Schema.Array(CamPlacement).check(Schema.isMaxLength(8)),
  /** Tracks whose audio is mixed in. */
  audioTrackIds: Schema.Array(Id),
});
export type ClipLayout = typeof ClipLayout.Type;

export const ClipRequested = defineEvent("ClipRequested", {
  schema: Schema.Struct({
    clipId: Id,
    sessionId: Id,
    title: Title,
    /** In and out points on the session's timeline. */
    start: Seconds,
    end: Seconds,
    layout: ClipLayout,
    requestedByUserId: Schema.String,
    requestedAt: Timestamp,
  }),
});

export const ClipRendered = defineEvent("ClipRendered", {
  schema: Schema.Struct({
    file: MediaKey,
    duration: Seconds,
    sizeBytes: Schema.Int,
    width: Schema.Int,
    height: Schema.Int,
  }),
});

export const ClipFailed = defineEvent("ClipFailed", {
  schema: Schema.Struct({ reason: Schema.String }),
});

export const ClipRenamed = defineEvent("ClipRenamed", {
  schema: Schema.Struct({ title: Title }),
});

/** Whether the clip's share link works without signing in. Off by default. */
export const ClipVisibilityChanged = defineEvent("ClipVisibilityChanged", {
  schema: Schema.Struct({ public: Schema.Boolean }),
});

export const ClipDeleted = defineEvent("ClipDeleted", {
  schema: Schema.Struct({}),
});

export const clipEvents = [
  ClipRequested,
  ClipRendered,
  ClipFailed,
  ClipRenamed,
  ClipVisibilityChanged,
  ClipDeleted,
] as const;
