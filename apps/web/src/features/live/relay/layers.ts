/**
 * The sizes a picture is sent in on the relay, and which of them a viewer
 * should be sent.
 *
 * A webcam goes up in two sizes (simulcast), as in the relay spike (D38):
 * the full picture, which is what is recorded and what a large view gets,
 * and a quarter-size one for the camera strip, so that five thumbnails do
 * not cost five full pictures of download. Game feeds go up in one size:
 * they are watched large or not at all.
 */
import type { VideoPublishSettings } from "../room.ts";
import type { VideoLayer } from "./media.ts";

/** The small copy of a webcam: a quarter of the width and height. */
const SMALL = { rid: "q", scaleResolutionDownBy: 4, maxBitrate: 200_000 } as const;

/** The layer numbers the relay's `setPreferredLayers` takes. 0 is the smallest. */
export const SMALL_LAYER = 0;
export const FULL_LAYER = 1;

/** A webcam's two sizes, smallest first. The full one is sent as the page's settings say. */
export const cameraLayers = (settings: VideoPublishSettings): ReadonlyArray<VideoLayer> => [
  { ...SMALL, maxFramerate: settings.maxFramerate },
  { rid: "f", scaleResolutionDownBy: 1, maxBitrate: settings.maxBitrate, maxFramerate: settings.maxFramerate },
];

/** A game feed's one size. */
export const singleLayer = (settings: VideoPublishSettings): ReadonlyArray<VideoLayer> => [
  { maxBitrate: settings.maxBitrate, maxFramerate: settings.maxFramerate },
];

/**
 * The layer to ask for, for a webcam drawn `drawnWidth` device pixels wide
 * (the widest, when it is on the page more than once; undefined when it is
 * not on the page at all). The small copy is used until it would have to be
 * stretched by more than a fifth.
 */
export const layerForWidth = (drawnWidth: number | undefined, capturedWidth: number): number => {
  if (drawnWidth === undefined) return SMALL_LAYER;
  const smallWidth = capturedWidth / SMALL.scaleResolutionDownBy;
  return drawnWidth > smallWidth * 1.2 ? FULL_LAYER : SMALL_LAYER;
};
