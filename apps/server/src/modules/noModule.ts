import { defaultReferenceTrack, type GameModule } from "@smash-clips/core";

/** The id of the "no module" default. No real module may use it. */
export const NO_MODULE_ID = "none";

/**
 * What a session gets when it names no module, or one this deployment does
 * not have: the room, recording, markers and manual clips, and nothing
 * game-specific.
 */
export const noModule: GameModule = {
  id: NO_MODULE_ID,
  name: "No game module",
  modes: [],
  feedLayout: "shared-screen",
  events: [],
  rankedOutcome: false,
  referenceTrack: defaultReferenceTrack,
  highlights: () => [],
};
