/**
 * How each kind of video is published.
 *
 * Everything here is recorded by copying what the browser sends, so the
 * settings are about the recording as much as about the room:
 *
 * - H.264, so the file is an MP4 with no transcoding.
 * - No simulcast and no backup codec: one stream, one file.
 * - `maintain-resolution`: a browser normally starts small and grows the
 *   picture as it learns the bandwidth, and a recording that changes size
 *   mid-file is broken (docs/DECISIONS.md D16). With this the browser lowers
 *   the frame rate instead when bandwidth is short.
 */
import { gameTrackName } from "@smash-clips/core";
import type { CaptureCardSettings, VideoPublishSettings } from "./room.ts";

const recorded = {
  videoCodec: "h264",
  simulcast: false,
  degradationPreference: "maintain-resolution",
  backupCodec: false,
} as const;

/** A webcam: 720p is plenty for a face in the corner of a clip. */
export const CAMERA_PUBLISH: VideoPublishSettings = {
  ...recorded,
  capture: { width: 1280, height: 720, frameRate: 30 },
  maxBitrate: 1_700_000,
  maxFramerate: 30,
};

/**
 * A game feed: up to 1080p60 at 8 Mbps, so HUD text stays readable
 * (DESIGN.md asks for roughly 6 to 12 Mbps). A device that cannot do 1080p
 * gives its own best size.
 */
const GAME_PUBLISH: VideoPublishSettings = {
  ...recorded,
  capture: { width: 1920, height: 1080, frameRate: 60 },
  maxBitrate: 8_000_000,
  maxFramerate: 60,
};

export const SCREEN_PUBLISH: VideoPublishSettings = GAME_PUBLISH;

export const DEFAULT_GAME_LABEL = "Game";

/** What the user typed, tidied: no stray spaces, never empty, short enough for a track name. */
export const gameLabel = (typed: string): string => typed.trim().slice(0, 40) || DEFAULT_GAME_LABEL;

export const captureCardPublish = (typedLabel: string): CaptureCardSettings => ({
  ...GAME_PUBLISH,
  name: gameTrackName(gameLabel(typedLabel)),
});
