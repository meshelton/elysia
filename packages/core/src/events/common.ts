import * as Schema from "effect/Schema";

/** A moment on the server's clock, ISO 8601 in UTC, e.g. `2026-11-30T20:01:12.345Z`. */
export const Timestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/),
).pipe(Schema.brand("Timestamp"));
export type Timestamp = typeof Timestamp.Type;

export const timestamp = (date: Date = new Date()): Timestamp => Timestamp.make(date.toISOString());

/** A position on a session's timeline, in seconds from the session's time zero. */
export const Seconds = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
export type Seconds = typeof Seconds.Type;

/** What a recorded track is. A game feed may carry audio; a camera never does. */
export const TrackKind = Schema.Literals(["camera", "mic", "game"]);
export type TrackKind = typeof TrackKind.Type;

/** A key in the media bucket, e.g. `sessions/<id>/original/<track>.mp4`. */
export const MediaKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512));
export type MediaKey = typeof MediaKey.Type;

export const Title = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100));
