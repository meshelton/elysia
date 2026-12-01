/**
 * Browser previews of a session's tracks.
 *
 * The settings are the ones the current site's uploader uses (`upload.py`:
 * `make_game_preview`, `make_webcam_preview`), so the viewer behaves the
 * same: the game at 720p with all audio mixed into one track, cameras at
 * 360p and silent, and a keyframe every second so seeking is instant.
 *
 * Test sessions use these now; phase 3's assembly reuses them on real
 * recordings.
 */
import * as Effect from "effect/Effect";
import { ffmpeg, probe, type MediaToolError } from "./ffmpeg.ts";

export const GAME_PREVIEW_HEIGHT = 720;
export const CAMERA_PREVIEW_HEIGHT = 360;
export const PREVIEW_FPS = 30;

/** H.264 at a constant quality, with a keyframe exactly every second. */
const videoArgs = (crf: number, fps: number): ReadonlyArray<string> => [
  "-c:v", "libx264", "-preset", "veryfast", "-crf", String(crf),
  // A fixed keyframe interval (and no extra ones at scene cuts) means the
  // browser can jump to any second without decoding from far back.
  "-g", String(fps), "-keyint_min", String(fps), "-sc_threshold", "0",
];

const scaleFilter = (height: number, fps: number) => `scale=-2:${height},fps=${fps},format=yuv420p`;

export interface MicInput {
  readonly path: string;
  /**
   * Seconds the mic is shifted against the game's timeline. Positive: the
   * mic started later, so it is delayed. Negative: it started earlier, so
   * its beginning is cut.
   */
  readonly offset: number;
}

/**
 * The filter chain that puts one audio input on the game's timeline, in a
 * common format so the inputs can be mixed.
 */
export const placeAudio = (input: string, offset: number, output: string): string => {
  const format = "aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo";
  const place =
    offset > 0
      ? `,adelay=delays=${Math.round(offset * 1000)}:all=1`
      : offset < 0
        ? `,atrim=start=${-offset},asetpts=PTS-STARTPTS`
        : "";
  return `${input}${format}${place}${output}`;
};

/**
 * The game preview: 720p H.264, with the game's own audio (if it has any)
 * and every mic mixed into one stereo AAC track.
 *
 * The preview is exactly as long as the game video. Audio that runs past
 * the end is cut, and anywhere no input has sound is silent, so the track
 * always spans the whole video.
 */
export const makeGamePreview = (input: {
  readonly game: string;
  readonly mics?: ReadonlyArray<MicInput>;
  readonly output: string;
  readonly fps?: number;
}): Effect.Effect<void, MediaToolError> =>
  Effect.gen(function* () {
    const fps = input.fps ?? PREVIEW_FPS;
    const mics = input.mics ?? [];
    const game = yield* probe(input.game);

    // Input 0 is the game, inputs 1..n the mics, and the last is endless
    // silence: it gives the mix something to hold when nothing else plays,
    // and means there is an audio track even with no audio inputs at all.
    const silence = mics.length + 1;
    const sources = [
      ...(game.audio.length > 0 ? [placeAudio("[0:a:0]", 0, "[game]")] : []),
      ...mics.map((mic, index) => placeAudio(`[${index + 1}:a:0]`, mic.offset, `[mic${index}]`)),
      placeAudio(`[${silence}:a:0]`, 0, "[silence]"),
    ];
    const labels = [
      ...(game.audio.length > 0 ? ["[game]"] : []),
      ...mics.map((_, index) => `[mic${index}]`),
      "[silence]",
    ];
    const graph = [
      `[0:v:0]${scaleFilter(GAME_PREVIEW_HEIGHT, fps)}[v]`,
      ...sources,
      // normalize=0 keeps every input at its own volume instead of
      // turning each down as more are added.
      `${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=longest[a]`,
    ].join(";");

    yield* ffmpeg([
      "-i", input.game,
      ...mics.flatMap((mic) => ["-i", mic.path]),
      "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
      "-filter_complex", graph,
      "-map", "[v]", "-map", "[a]",
      ...videoArgs(26, fps),
      "-c:a", "aac", "-b:a", "128k", "-ac", "2",
      // The silence never ends, so the game's length ends the file.
      "-t", String(game.duration),
      "-movflags", "+faststart",
      input.output,
    ]);
  });

/** A camera preview: 360p H.264 with no audio. */
export const makeCameraPreview = (input: {
  readonly camera: string;
  readonly output: string;
  readonly fps?: number;
}): Effect.Effect<void, MediaToolError> => {
  const fps = input.fps ?? PREVIEW_FPS;
  return ffmpeg([
    "-i", input.camera,
    "-map", "0:v:0", "-an",
    "-vf", scaleFilter(CAMERA_PREVIEW_HEIGHT, fps),
    ...videoArgs(30, fps),
    "-movflags", "+faststart",
    input.output,
  ]);
};
