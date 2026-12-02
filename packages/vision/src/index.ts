/**
 * Vision: detectors written in Rust (crates/vision), used from Node.
 *
 * - `createDetector` / `Detector`: one detector per feed; picture and sound
 *   in, observations out. Loads the native addon into this process.
 * - `readFrames`, `readAudio`, `analyzeRecording`: the offline pass over a
 *   recording.
 * - `startVisionWorker`: the same offline pass in a supervised child process,
 *   so native code cannot crash the caller. This is what a server uses.
 * - `makeTestMedia`: generated recordings for the `test-pattern` detector.
 *
 * Importing this package does not load the addon; the first call that needs
 * it does. See docs/spikes/vision-neon.md and docs/DECISIONS.md (D35).
 */
export { addonBuilt, addonPath, BUILD_COMMAND, VisionAddonMissing } from "./native.ts";
export type { FaultKind } from "./native.ts";
export { bytesPerPixel, createDetector, detectorIds, VisionError } from "./detector.ts";
export type {
  AudioChunk,
  AudioWants,
  Detector,
  DetectorSettings,
  Frame,
  Observation,
  PixelFormat,
  Region,
  VideoWants,
  VisionErrorCode,
  Wants,
} from "./detector.ts";
export { audioArgs, FfmpegFailed, frameArgs, probe, readAudio, readFrames } from "./ffmpeg.ts";
export type { AudioSource, FrameSource, Probe, RecordingSource } from "./ffmpeg.ts";
export { analyzeRecording } from "./offline.ts";
export type { AnalyzeOptions, AnalyzeProgress } from "./offline.ts";
export { startVisionWorker, VisionJobFailed, VisionWorkerFailed } from "./supervisor.ts";
export type { AnalyzeCallOptions, AnalyzeJob, VisionWorker, VisionWorkerOptions, WorkerEvent } from "./supervisor.ts";
export { makeTestMedia, testAudioGraph, testVideoGraph } from "./testMedia.ts";
export type { TestAudio, TestMedia, TestMediaEncoding, TestVideo } from "./testMedia.ts";
