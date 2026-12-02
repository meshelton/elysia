/**
 * The Smash Ultimate game module (DESIGN.md "Smash module: detection and stats").
 *
 *   observations.ts  what a detector reports: the one spec, for the detector and the rules
 *   evaluation.ts    measuring: the matches shown against what is known of a night
 *   detector.ts      how the server calls the detector program
 *   rules.ts         which events an observation leads to
 *   events.ts        the module's own events (`smash/KO`, `smash/ResultsRead`, …)
 *   state.ts         one match's stream, folded: each run's reading and a person's corrections
 *   view.ts          a match as shown: the run, the results screen over it, corrections over that
 *   derive.ts        mode from meters, places from stocks, who got which KO
 *   stats.ts         records, head-to-head, characters, stages, duos and the OpenSkill rating
 *   highlights.ts    every KO as a suggested clip
 *   correction.ts    "fix this match"
 *   names.ts         matching a nickname on screen to the nicknames people are known by
 *   api.ts, model.ts the pages' HTTP API and what it carries
 */
import { defaultReferenceTrack, type GameModule } from "@smash-clips/core";
import { smashDetector } from "./detector.ts";
import { smashEvents } from "./events.ts";
import { smashHighlights } from "./highlights.ts";
import { smashDetection } from "./rules.ts";
import { SMASH_MODULE_ID } from "./view.ts";

export * from "./api.ts";
export * from "./characters.ts";
export * from "./correction.ts";
export * from "./derive.ts";
export * from "./detector.ts";
export * from "./evaluation.ts";
export * from "./events.ts";
export * from "./highlights.ts";
export * from "./model.ts";
export * from "./names.ts";
export * from "./observations.ts";
export * from "./rules.ts";
export * from "./state.ts";
export * from "./stats.ts";
export * from "./synthetic.ts";
export * from "./view.ts";

export const smashModule: GameModule = {
  id: SMASH_MODULE_ID,
  name: "Super Smash Bros. Ultimate",
  modes: ["1v1", "ffa", "2v2"],
  // Everyone plays on one screen, online or on one console; the game feed is that screen.
  feedLayout: "shared-screen",
  events: smashEvents,
  // Every mode has a winner, so every mode is rated.
  rankedOutcome: true,
  referenceTrack: defaultReferenceTrack,
  highlights: smashHighlights,
  detection: smashDetection,
  detector: smashDetector,
};
