/**
 * The offline pass: run a module's detector over a whole recording.
 *
 *   for await (const seen of analyzeRecording({ source, moduleId: "smash" })) { ... }
 *
 * The detector says what it wants (`detector.wants`): video at some rate,
 * size and region, sound at some sample rate, or both. This reads exactly
 * that from the recording with ffmpeg, one ffmpeg for the picture and one
 * for the sound, and hands the detector whichever comes earlier in the
 * recording, so it sees and hears the feed in step.
 *
 * Two ffmpeg processes instead of one with two outputs, because:
 * - each can then be read only when its next item is wanted, with no way for
 *   one full pipe to hold up the other;
 * - LiveKit records sound to its own file (Opus in OGG, docs/spikes/
 *   recording.md), so the two often are separate sources anyway
 *   (`audioSource`);
 * - a detector that wants only sound never decodes a picture, which makes
 *   it hundreds of times faster (docs/spikes/vision-neon.md).
 *
 * One item is in flight at a time. The next is not read from ffmpeg until the
 * detector has answered for this one and the consumer has taken its
 * observations, so a slow detector or a slow consumer slows ffmpeg down
 * instead of filling memory. Stop iterating or abort `signal` to cancel;
 * both ffmpegs are killed and the detector closed either way.
 *
 * This runs in whichever process calls it. To keep a native crash away from
 * that process, call it through the supervised worker (`supervisor.ts`).
 */
import { createDetector } from "./detector.ts";
import type { AudioChunk, DetectorSettings, Frame, Observation } from "./detector.ts";
import { readAudio, readFrames } from "./ffmpeg.ts";
import type { RecordingSource } from "./ffmpeg.ts";

export interface AnalyzeProgress {
  /** Frames the detector has answered for. */
  readonly frames: number;
  /** Seconds of sound the detector has answered for. */
  readonly audioSeconds: number;
  /** How far into the feed's timeline the detector has got, in seconds. */
  readonly at: number;
}

export interface AnalyzeOptions extends RecordingSource {
  /** Which module's detector to run. */
  readonly moduleId: string;
  /** The module's options for this feed. */
  readonly detectorOptions?: Readonly<Record<string, unknown>>;
  readonly detectorSettings?: DetectorSettings;
  /** Where the feed's sound is, when it is not in `source` (a separate audio recording). */
  readonly audioSource?: string;
  /** Frames per second to give the detector, instead of the rate it asked for. */
  readonly fps?: number;
  /** Called after every frame and every run of sound. */
  readonly onProgress?: (progress: AnalyzeProgress) => void;
}

const ended: IteratorResult<never, void> = { done: true, value: undefined };

export async function* analyzeRecording(options: AnalyzeOptions): AsyncGenerator<Observation, void, void> {
  const detector = await createDetector(options.moduleId, options.detectorOptions ?? {}, options.detectorSettings);
  const { wants } = detector;
  const recording: RecordingSource = {
    source: options.source,
    ...(options.start !== undefined ? { start: options.start } : {}),
    ...(options.end !== undefined ? { end: options.end } : {}),
    ...(options.threads !== undefined ? { threads: options.threads } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.ffmpegPath ? { ffmpegPath: options.ffmpegPath } : {}),
    ...(options.ffprobePath ? { ffprobePath: options.ffprobePath } : {}),
  };
  const frames = wants.video
    ? readFrames({
        ...recording,
        fps: options.fps ?? wants.video.fps,
        format: wants.video.format,
        region: wants.video.region,
        scale: { width: wants.video.width, height: wants.video.height },
      })
    : undefined;
  const sound = wants.audio
    ? readAudio({ ...recording, source: options.audioSource ?? options.source, sampleRate: wants.audio.sampleRate })
    : undefined;

  let frameCount = 0;
  let audioSeconds = 0;
  try {
    // Both ffmpegs start now; opening a link takes a moment each.
    const nextFrame = (): Promise<IteratorResult<Frame, void>> => frames?.next() ?? Promise.resolve(ended);
    const nextSound = (): Promise<IteratorResult<AudioChunk, void>> => sound?.next() ?? Promise.resolve(ended);
    let [frame, chunk] = await Promise.all([nextFrame(), nextSound()]);
    while (!frame.done || !chunk.done) {
      let seen: Observation[];
      let at: number;
      if (!frame.done && (chunk.done || frame.value.at < chunk.value.at)) {
        // Borrowed: the buffer is readFrames' own, and it is not refilled
        // until this promise has settled and the next frame is asked for.
        seen = await detector.pushVideoBorrowed(frame.value);
        at = frame.value.at;
        frameCount += 1;
        frame = await nextFrame();
      } else if (!chunk.done) {
        seen = await detector.pushAudio(chunk.value);
        audioSeconds += chunk.value.samples.length / chunk.value.sampleRate;
        at = chunk.value.at;
        chunk = await nextSound();
      } else break;
      options.onProgress?.({ frames: frameCount, audioSeconds, at });
      yield* seen;
    }
    yield* await detector.close();
  } finally {
    // After an error or a cancel: stop both ffmpegs (returning a generator
    // runs its `finally`, which kills its ffmpeg) and close the detector. A
    // second close is harmless.
    await Promise.allSettled([frames?.return(), sound?.return()]);
    await detector.close().catch(() => undefined);
  }
}
