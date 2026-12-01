/**
 * A stand-in game module.
 *
 * It exists to prove the module interface with something that is not a real
 * game: one event of its own, one mode, and highlights made from that
 * event. Tests and local development can install it; nothing in it knows
 * about any particular game or about detection.
 */
import {
  Id,
  Seconds,
  defaultReferenceTrack,
  defineEvent,
  type DecodedEvent,
  type GameModule,
  type Highlight,
} from "@smash-clips/core";
import * as Schema from "effect/Schema";

/** Somebody scored. `at` is the moment on the session's timeline. */
export const Scored = defineEvent("stub/Scored", {
  schema: Schema.Struct({
    at: Seconds,
    /** The track of whoever scored. */
    trackId: Id,
    points: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
});

export const stubEvents = [Scored] as const;

const isScored = (event: DecodedEvent): event is DecodedEvent<typeof Scored> => event.type === Scored.type;

/** One highlight per score, in timeline order. Other events are ignored. */
export const stubHighlights = (events: ReadonlyArray<DecodedEvent>): ReadonlyArray<Highlight> =>
  events
    .filter(isScored)
    .map(({ payload }) => ({
      at: payload.at,
      label: payload.points === 1 ? "Scored 1 point" : `Scored ${payload.points} points`,
      trackIds: [payload.trackId],
    }))
    .sort((a, b) => a.at - b.at);

export const stubModule: GameModule = {
  id: "stub",
  name: "Stub game",
  modes: ["free-for-all"],
  feedLayout: "shared-screen",
  events: stubEvents,
  rankedOutcome: false,
  referenceTrack: defaultReferenceTrack,
  highlights: stubHighlights,
};
