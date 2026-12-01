/**
 * Synthetic session media, made with ffmpeg.
 *
 * Phase 2 has no upload path and no recording yet (DECISIONS.md D21), so
 * the site is built against sessions generated here. Each file is made so a
 * person or a test can tell at a glance that sync and mixing are right:
 * the game shows its running time, every camera is its own colour with its
 * name on it, and every mic is a different pitch that beeps on the second.
 */
import * as Effect from "effect/Effect";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ffmpeg, type MediaToolError } from "./ffmpeg.ts";

export const GAME_WIDTH = 1280;
export const GAME_HEIGHT = 720;
export const GAME_FPS = 30;
/** Cameras are a different shape from the game, as real webcams are. */
export const CAMERA_WIDTH = 640;
export const CAMERA_HEIGHT = 480;
/** The game's continuous tone, in Hz. */
export const GAME_TONE = 440;
/** How long each mic's beep lasts, at the start of every second. */
export const MIC_PULSE_SECONDS = 0.2;
/** ffmpeg's sine source peaks at an eighth of full scale; this is the game tone's level. */
export const GAME_TONE_LEVEL = 0.125;
/** Gain on a mic's sine, making its beeps peak at 0.2 of full scale: clear, without clipping when four beep at once. */
const MIC_GAIN = 1.6;
export const MIC_TONE_LEVEL = GAME_TONE_LEVEL * MIC_GAIN;

const CAMERA_COLOURS = ["0x1f77b4", "0xd62728", "0x2ca02c", "0x9467bd", "0xff7f0e", "0x17becf"] as const;

/** A colour for the nth camera. They repeat after six. */
export const cameraColour = (index: number): string => CAMERA_COLOURS[index % CAMERA_COLOURS.length]!;

/** The nth mic's pitch in Hz: 660, 880, 1100, … All differ from each other and from the game's tone. */
export const micFrequency = (index: number): number => 660 + 220 * index;

export interface GenerateOptions {
  /** An existing directory to write into. */
  readonly directory: string;
  /** Seconds. Default 4. */
  readonly duration?: number;
  /** One camera per label. Default two. */
  readonly cameras?: ReadonlyArray<string>;
  /** One mic per label. Default two. */
  readonly mics?: ReadonlyArray<string>;
}

export interface GeneratedMedia {
  readonly duration: number;
  readonly game: { readonly path: string; readonly tone: number };
  readonly cameras: ReadonlyArray<{ readonly label: string; readonly path: string; readonly colour: string }>;
  readonly mics: ReadonlyArray<{ readonly label: string; readonly path: string; readonly frequency: number }>;
}

export const DEFAULT_DURATION = 4;
export const DEFAULT_CAMERAS: ReadonlyArray<string> = ["Camera 1", "Camera 2"];
export const DEFAULT_MICS: ReadonlyArray<string> = ["Mic 1", "Mic 2"];

/** Fast, small encodes: this is test data, and it is re-encoded for previews anyway. */
const quickVideo = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"] as const;

export const generateSessionMedia = (options: GenerateOptions): Effect.Effect<GeneratedMedia, MediaToolError> =>
  Effect.gen(function* () {
    const duration = options.duration ?? DEFAULT_DURATION;
    const cameraLabels = options.cameras ?? DEFAULT_CAMERAS;
    const micLabels = options.mics ?? DEFAULT_MICS;
    const length = String(duration);
    const inDirectory = { cwd: options.directory };

    const gamePath = join(options.directory, "game.mp4");
    yield* ffmpeg(
      [
        "-f", "lavfi", "-i", `testsrc2=size=${GAME_WIDTH}x${GAME_HEIGHT}:rate=${GAME_FPS}`,
        "-f", "lavfi", "-i", `sine=frequency=${GAME_TONE}:sample_rate=48000`,
        // The running time, large and boxed so it survives the preview's scaling.
        "-vf", "drawtext=text='%{pts\\:hms}':fontsize=96:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=16:x=(w-text_w)/2:y=(h-text_h)/2",
        // ffmpeg's sine source is quiet (an eighth of full scale); left as is,
        // it leaves room for the mics on top of it in the preview's mix.
        ...quickVideo,
        "-c:a", "aac", "-b:a", "128k", "-ac", "2",
        "-t", length,
        gamePath,
      ],
      inDirectory,
    );

    const cameras = yield* Effect.forEach(cameraLabels, (label, index) =>
      Effect.gen(function* () {
        const path = join(options.directory, `camera-${index}.mp4`);
        const colour = cameraColour(index);
        // The label is read from a file, named relative to the working
        // directory, so no character in it (quotes, colons, percent signs)
        // needs escaping for ffmpeg's filter syntax.
        const labelFile = `camera-${index}.txt`;
        const labelPath = join(options.directory, labelFile);
        yield* Effect.promise(() => writeFile(labelPath, label));
        yield* ffmpeg(
          [
            "-f", "lavfi", "-i", `color=c=${colour}:size=${CAMERA_WIDTH}x${CAMERA_HEIGHT}:rate=${GAME_FPS}`,
            "-vf", `drawtext=textfile=${labelFile}:expansion=none:fontsize=56:fontcolor=white:x=(w-text_w)/2:y=(h-text_h)/2`,
            ...quickVideo,
            "-an",
            "-t", length,
            path,
          ],
          inDirectory,
        ).pipe(Effect.ensuring(Effect.promise(() => rm(labelPath, { force: true }))));
        return { label, path, colour };
      }),
    );

    const mics = yield* Effect.forEach(micLabels, (label, index) =>
      Effect.gen(function* () {
        const path = join(options.directory, `mic-${index}.ogg`);
        const frequency = micFrequency(index);
        yield* ffmpeg([
          "-f", "lavfi", "-i", `sine=frequency=${frequency}:sample_rate=48000`,
          // Sound for the first part of every second, silence for the rest:
          // a beep whose position shows whether the track is in sync.
          "-af", `volume=volume='${MIC_GAIN}*lt(mod(t,1),${MIC_PULSE_SECONDS})':eval=frame`,
          "-c:a", "libopus", "-b:a", "64k", "-ac", "1",
          "-t", length,
          path,
        ]);
        return { label, path, frequency };
      }),
    );

    return { duration, game: { path: gamePath, tone: GAME_TONE }, cameras, mics };
  });
