/**
 * How the server calls `smash-detect` (`crates/smash-detect`), the Smash
 * detector (DECISIONS.md D36, D47). Its observations are the ones
 * `observations.ts` describes.
 *
 * - Offline, over a whole recording: five pictures a second and the whole
 *   sound, two decoding threads (a small server has two cores).
 * - Live: about one picture a second (the game feed's keyframes) and the
 *   sound as it comes. What that costs each reading is in
 *   docs/spikes/smash-detector.md; the detector itself leaves out what it
 *   cannot stand behind at that rate (damage numbers).
 */
import type { DetectorDescription } from "@smash-clips/core";
import { recordedKinds } from "./observations.ts";

/** The detector compares 1280x720 pictures with references cut at that size. */
const PICTURE = { width: 1280, height: 720 } as const;

export const smashDetector: DetectorDescription = {
  offlineArgs: ({ picture, sound }) => [
    picture,
    "--threads",
    "2",
    ...(sound === undefined ? [] : ["--sound", sound.file, "--sound-offset", String(sound.offsetSeconds)]),
  ],
  liveArgs: ({ picturesPerSecond }) => ["live", "--rate", String(picturesPerSecond)],
  livePicture: { ...PICTURE, perSecond: 1 },
  recordedKinds,
};
