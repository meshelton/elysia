/**
 * Builds the ffmpeg command that cuts a clip from the full-quality originals.
 *
 * How a clip is made, in plain terms:
 *   - ffmpeg opens each original and jumps straight to the In point (over
 *     HTTP it asks storage for just the bytes it needs, not the whole file).
 *   - Each camera is shrunk and laid over the game picture where the layout
 *     says. With no game picture the cameras sit on a black frame instead.
 *   - Only the chosen audio tracks are mixed together.
 *   - The result is re-encoded to H.264 and AAC in an MP4, which plays
 *     everywhere. Re-encoding is needed anyway for the overlay and the mix,
 *     and it makes the cut frame-accurate instead of snapping to a keyframe.
 *
 * Everything here is pure: no ffmpeg is run and no file is touched, so the
 * layout and timing maths can be tested on their own.
 */
import type { RenderRequest } from "../services/Clipper.ts";

export interface EncodeSettings {
  /** x264 speed preset. Faster presets make bigger files at the same quality. */
  readonly preset: string;
  /** x264 quality: lower is better and bigger. */
  readonly crf: number;
  readonly audioBitrate: string;
}

/** The current site's settings, kept so clips look the same as today. */
export const defaultEncodeSettings: EncodeSettings = { preset: "veryfast", crf: 20, audioBitrate: "192k" };

/**
 * The frame used when there is no game picture to take a size from (a
 * cameras-only clip), and the frame rate of the black background whenever
 * one is needed. `RenderRequest` carries no size or rate for these cases.
 */
/** How long ffmpeg waits on a network source that has stopped sending. */
export const NETWORK_READ_TIMEOUT_SECONDS = 30;

export const fallbackCanvas = { width: 1920, height: 1080, fps: 30 } as const;

/** Thrown by `buildFfmpegArgs` for a request no ffmpeg command can satisfy. */
export class InvalidRenderRequest extends Error {
  override readonly name = "InvalidRenderRequest";
}

/** Rounds down to an even whole number: H.264 with 4:2:0 colour needs even sides. */
export const even = (n: number): number => {
  const whole = Math.trunc(n);
  return whole - (whole % 2);
};

/** The clip's frame: the game picture's size made even, or the fallback canvas. */
export const outputSize = (
  request: Pick<RenderRequest, "game" | "canvas">,
): { readonly width: number; readonly height: number } =>
  request.game === undefined
    ? {
        width: Math.max(2, even(request.canvas?.width ?? fallbackCanvas.width)),
        height: Math.max(2, even(request.canvas?.height ?? fallbackCanvas.height)),
      }
    : { width: Math.max(2, even(request.game.width)), height: Math.max(2, even(request.game.height)) };

/**
 * A camera's box in pixels of the output frame. The height is left to ffmpeg
 * (`scale=w:-2`), which keeps the camera's own shape.
 */
export const camBox = (
  cam: { readonly x: number; readonly y: number; readonly w: number },
  frame: { readonly width: number; readonly height: number },
): { readonly x: number; readonly y: number; readonly width: number } => ({
  // `+ 0` turns -0 into 0, so a tiny negative fraction does not print as "-0".
  x: Math.round(cam.x * frame.width) + 0,
  y: Math.round(cam.y * frame.height) + 0,
  width: Math.max(16, even(cam.w * frame.width)),
});

/**
 * Where to start reading a track for a clip that starts at `start`.
 *
 * `offset` is how many seconds after the session's time zero the track's own
 * time zero falls, so track time = session time - offset. If the clip starts
 * before the track does, the track is read from its beginning and held back
 * by `delay` seconds, so it appears once it really begins.
 */
export const seekFor = (start: number, offset: number): { readonly seek: number; readonly delay: number } => {
  const at = start - offset;
  return at < 0 ? { seek: 0, delay: -at } : { seek: at, delay: 0 };
};

/** Seconds as ffmpeg takes them, to the millisecond. */
const seconds = (n: number): string => n.toFixed(3);

/**
 * The ffmpeg arguments (without the program name) for a render request.
 * Throws `InvalidRenderRequest` if the request selects nothing or has no length.
 */
export const buildFfmpegArgs = (
  request: RenderRequest,
  settings: EncodeSettings = defaultEncodeSettings,
): Array<string> => {
  const duration = request.end - request.start;
  if (!Number.isFinite(request.start) || !Number.isFinite(duration) || request.start < 0 || duration <= 0) {
    throw new InvalidRenderRequest("The clip's Out point must come after its In point.");
  }
  const hasVideo = request.game !== undefined || request.cams.length > 0;
  if (!hasVideo && request.audio.length === 0) {
    throw new InvalidRenderRequest("Nothing selected: pick at least one video or audio source.");
  }

  // --- inputs ---
  // One ffmpeg input per distinct (source, seek point). A track used twice
  // (the game track for both picture and sound) is opened once.
  const inputArgs: Array<string> = [];
  const inputIndex = new Map<string, number>();
  const open = (track: { readonly source: string; readonly offset: number }) => {
    const { seek, delay } = seekFor(request.start, track.offset);
    const key = `${seconds(seek)}\n${track.source}`;
    let index = inputIndex.get(key);
    if (index === undefined) {
      index = inputIndex.size;
      inputIndex.set(key, index);
      // A source read over the network must not stall the render for ever:
      // give up on a read that has had no data for this long.
      if (/^https?:/i.test(track.source)) inputArgs.push("-rw_timeout", String(NETWORK_READ_TIMEOUT_SECONDS * 1_000_000));
      // -ss before -i: jump close to the In point first, then decode precisely from there.
      inputArgs.push("-ss", seconds(seek), "-i", track.source);
    }
    return { index, delay };
  };

  const filters: Array<string> = [];
  const maps: Array<string> = [];
  const frame = outputSize(request);

  // --- video ---
  if (hasVideo) {
    const canvas = `color=c=black:s=${frame.width}x${frame.height}:r=${request.canvas?.fps ?? fallbackCanvas.fps}:d=${seconds(duration)}`;
    let picture: string;
    if (request.game === undefined) {
      filters.push(`${canvas}[bg]`);
      picture = "[bg]";
    } else {
      const game = open(request.game);
      // Scaling to the even frame is a no-op for a normal recording. It also
      // makes the output size what was asked for, so camera boxes land exactly.
      const fit = `scale=${frame.width}:${frame.height},setsar=1`;
      if (game.delay === 0) {
        filters.push(`[${game.index}:v:0]${fit}[game]`);
        picture = "[game]";
      } else {
        // The clip starts before the game track does: black until it begins.
        filters.push(`${canvas}[bg]`);
        filters.push(`[${game.index}:v:0]${fit},setpts=PTS-STARTPTS+${seconds(game.delay)}/TB[late]`);
        filters.push(`[bg][late]overlay=0:0:eof_action=pass[game]`);
        picture = "[game]";
      }
    }
    // Cameras are drawn in order, so later ones sit on top.
    request.cams.forEach((cam, k) => {
      const { index, delay } = open(cam);
      const box = camBox(cam, frame);
      filters.push(`[${index}:v:0]scale=${box.width}:-2,setpts=PTS-STARTPTS+${seconds(delay)}/TB[c${k}]`);
      // eof_action=pass: when a camera's recording ends, the picture carries on without it.
      filters.push(`${picture}[c${k}]overlay=${box.x}:${box.y}:eof_action=pass[o${k}]`);
      picture = `[o${k}]`;
    });
    maps.push("-map", picture);
  }

  // --- audio ---
  // A track listed twice would otherwise be mixed in twice, at double volume.
  const voices = new Map<string, { index: number; delay: number }>();
  for (const track of request.audio) {
    const voice = open(track);
    voices.set(`${voice.index}:${seconds(voice.delay)}`, voice);
  }
  const mixed = [...voices.values()].map(({ index, delay }, k) => {
    if (delay === 0) return `[${index}:a:0]`;
    filters.push(`[${index}:a:0]adelay=${Math.round(delay * 1000)}:all=1[a${k}]`);
    return `[a${k}]`;
  });
  if (mixed.length === 1) {
    // "[2:a:0]" is a filter pad and must be mapped as a stream ("2:a:0") when no filter touched it.
    const only = mixed[0]!;
    maps.push("-map", only.startsWith("[a") ? only : only.slice(1, -1));
  } else if (mixed.length > 1) {
    // normalize=0 keeps each track at its recorded volume (amix would
    // otherwise turn each one down to make room for the others).
    filters.push(`${mixed.join("")}amix=inputs=${mixed.length}:normalize=0:duration=longest[a]`);
    maps.push("-map", "[a]");
  }

  return [
    "-hide_banner",
    "-nostdin",
    "-y",
    "-nostats",
    ...inputArgs,
    ...(filters.length > 0 ? ["-filter_complex", filters.join(";")] : []),
    ...maps,
    // Don't copy a recording's chapter markers into the clip (their times would be wrong).
    "-map_chapters",
    "-1",
    "-t",
    seconds(duration),
    ...(hasVideo
      ? ["-c:v", "libx264", "-preset", settings.preset, "-crf", String(settings.crf), "-pix_fmt", "yuv420p"]
      : ["-vn"]),
    // Always stereo: a lone mono mic would otherwise give a mono clip.
    ...(mixed.length > 0 ? ["-c:a", "aac", "-ac", "2", "-b:a", settings.audioBitrate] : ["-an"]),
    // Put the index at the front of the file, so playback starts before the download ends.
    "-movflags",
    "+faststart",
    request.outputPath,
  ];
};
