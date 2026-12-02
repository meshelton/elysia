/**
 * The ffmpeg and ffprobe work of assembly: measuring a recording and making
 * the two kinds of browser preview.
 *
 * The preview settings are the ones in `seed/previews.ts` (which are the
 * current site's). They are rebuilt here rather than called there because
 * real recordings need three things the seed versions cannot do:
 *   - inputs are links into the bucket, so each needs a network read timeout;
 *   - a game feed's sound is usually a separate track, placed at its own offset;
 *   - a camera's picture can change size mid-file, so the preview is given a
 *     fixed frame instead of following the input.
 *
 * The argument builders are pure. `ffmpegMediaTools` runs them.
 */
import * as Effect from "effect/Effect";
import { execFile } from "node:child_process";
import { NETWORK_READ_TIMEOUT_SECONDS } from "@smash-clips/clipper";
import { ffmpeg, MediaToolError, readProbe, type MediaInfo } from "../seed/ffmpeg.ts";
import { CAMERA_PREVIEW_HEIGHT, GAME_PREVIEW_HEIGHT, PREVIEW_FPS, placeAudio } from "../seed/previews.ts";

/**
 * The options that go before an input. For a link, ffmpeg is told to give up
 * on a read that has had no data for a while; without this a stalled
 * connection would hang the encode, and with it every session waiting behind.
 */
export const inputOptions = (source: string): ReadonlyArray<string> =>
  /^https?:/i.test(source) ? ["-rw_timeout", String(NETWORK_READ_TIMEOUT_SECONDS * 1_000_000)] : [];

const input = (source: string): ReadonlyArray<string> => [...inputOptions(source), "-i", source];

/** Rounds to the nearest even whole number, at least 2: H.264 with 4:2:0 colour needs even sides. */
const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);

/** The preview's frame: the given height, and the width that keeps the picture's shape. */
export const previewSize = (
  original: { readonly width: number; readonly height: number },
  height: number,
): { readonly width: number; readonly height: number } => ({
  width: even((original.width * height) / original.height),
  height,
});

/**
 * Scales the picture into a fixed frame, with bars if its shape differs.
 *
 * For a file whose picture keeps one size this is a plain resize. For one
 * that changes size part-way (a camera not published at a fixed resolution)
 * every frame still comes out the same size, which the encoder requires.
 */
export const frameFilter = (size: { readonly width: number; readonly height: number }, fps: number): string =>
  [
    `scale=${size.width}:${size.height}:force_original_aspect_ratio=decrease`,
    `pad=${size.width}:${size.height}:(ow-iw)/2:(oh-ih)/2`,
    "setsar=1",
    `fps=${fps}`,
    "format=yuv420p",
  ].join(",");

/** H.264 at a constant quality, with a keyframe exactly every second. */
const videoArgs = (crf: number, fps: number): ReadonlyArray<string> => [
  "-c:v", "libx264", "-preset", "veryfast", "-crf", String(crf),
  // A fixed keyframe interval (and no extra ones at scene cuts) means the
  // browser can jump to any second without decoding from far back.
  "-g", String(fps), "-keyint_min", String(fps), "-sc_threshold", "0",
];

export interface GamePreviewRequest {
  /** The game recording: a path or a link. */
  readonly source: string;
  readonly width: number;
  readonly height: number;
  /** Length of the game recording in seconds; the preview is exactly this long. */
  readonly duration: number;
  /** True when the game recording has sound of its own to put in the mix. */
  readonly ownAudio: boolean;
  /** Every other sound source, with its shift against the game picture in seconds. */
  readonly audio: ReadonlyArray<{ readonly source: string; readonly offset: number }>;
  readonly output: string;
}

/**
 * The game preview: 720p H.264, with every sound source mixed into one
 * stereo AAC track. Where no source has sound the track is silent, so it
 * always spans the whole picture.
 */
export const gamePreviewArgs = (request: GamePreviewRequest): ReadonlyArray<string> => {
  const fps = PREVIEW_FPS;
  // Input 0 is the game, inputs 1..n the other sound sources, and the last is
  // endless silence: it gives the mix something to hold when nothing else
  // plays, and means there is an audio track even with no sound at all.
  const silence = request.audio.length + 1;
  const sources = [
    ...(request.ownAudio ? [placeAudio("[0:a:0]", 0, "[own]")] : []),
    ...request.audio.map((source, index) => placeAudio(`[${index + 1}:a:0]`, source.offset, `[a${index}]`)),
    placeAudio(`[${silence}:a:0]`, 0, "[silence]"),
  ];
  const labels = [...(request.ownAudio ? ["[own]"] : []), ...request.audio.map((_, index) => `[a${index}]`), "[silence]"];
  const graph = [
    `[0:v:0]${frameFilter(previewSize(request, GAME_PREVIEW_HEIGHT), fps)}[v]`,
    ...sources,
    // normalize=0 keeps every source at its own volume instead of turning
    // each down as more are added.
    `${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=longest[a]`,
  ].join(";");
  return [
    ...input(request.source),
    ...request.audio.flatMap((source) => input(source.source)),
    "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
    "-filter_complex", graph,
    "-map", "[v]", "-map", "[a]",
    ...videoArgs(26, fps),
    "-c:a", "aac", "-b:a", "128k", "-ac", "2",
    // The silence never ends, so the game's length ends the file.
    "-t", String(request.duration),
    "-movflags", "+faststart",
    request.output,
  ];
};

export interface CameraPreviewRequest {
  readonly source: string;
  readonly width: number;
  readonly height: number;
  readonly output: string;
}

/** A camera preview: 360p H.264 with no audio. */
export const cameraPreviewArgs = (request: CameraPreviewRequest): ReadonlyArray<string> => [
  ...input(request.source),
  "-map", "0:v:0", "-an",
  "-vf", frameFilter(previewSize(request, CAMERA_PREVIEW_HEIGHT), PREVIEW_FPS),
  ...videoArgs(30, PREVIEW_FPS),
  "-movflags", "+faststart",
  request.output,
];

/** The arguments that make ffprobe describe a file as JSON. */
export const probeArgs = (source: string): ReadonlyArray<string> => [
  "-v", "error",
  ...inputOptions(source),
  "-print_format", "json", "-show_format", "-show_streams",
  source,
];

/**
 * What a recording holds. The same answer as `probe` in `seed/ffmpeg.ts`,
 * which cannot be given the network timeout; the reading of ffprobe's
 * output is shared with it.
 */
export const probeRecording = (source: string): Effect.Effect<MediaInfo, MediaToolError> =>
  Effect.callback<MediaInfo, MediaToolError>((resume) => {
    const fail = (message: string) => resume(Effect.fail(new MediaToolError({ tool: "ffprobe", message })));
    const child = execFile("ffprobe", [...probeArgs(source)], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return fail(`${error.message}\n${String(stderr).trim().split("\n").slice(-6).join("\n")}`.trim());
      let info: MediaInfo | string;
      try {
        info = readProbe(JSON.parse(String(stdout)));
      } catch {
        info = "output is not JSON";
      }
      return typeof info === "string" ? fail(`${source}: ${info}`) : resume(Effect.succeed(info));
    });
    // Interrupting the effect stops ffprobe instead of leaving it running.
    return Effect.sync(() => void child.kill());
  });

/**
 * The three media jobs assembly needs. An interface so that the bookkeeping
 * around them (queueing, skipping, cleaning up) can be tested without
 * encoding anything.
 */
export interface MediaTools {
  readonly probe: (source: string) => Effect.Effect<MediaInfo, MediaToolError>;
  readonly gamePreview: (request: GamePreviewRequest) => Effect.Effect<void, MediaToolError>;
  readonly cameraPreview: (request: CameraPreviewRequest) => Effect.Effect<void, MediaToolError>;
}

/**
 * The real tools. No time limit is put on an encode: a night is hours of
 * video and takes as long as it takes. A stalled network read is what the
 * read timeout on each input is for.
 */
export const ffmpegMediaTools: MediaTools = {
  probe: probeRecording,
  gamePreview: (request) => ffmpeg(gamePreviewArgs(request)),
  cameraPreview: (request) => ffmpeg(cameraPreviewArgs(request)),
};
