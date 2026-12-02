/**
 * Generated recordings for the `test-pattern` detector: ffmpeg draws a marker
 * the detector can read and plays a tone it can hear, so a test knows exactly
 * which observations to expect and when. The detector's side is described in
 * `crates/vision/src/test_pattern.rs`.
 *
 * The marker is the first twelve cells of a 32 by 18 grid's top row: white,
 * black, eight bits (most significant first), black, white. Its value counts
 * up by one every `markerEveryFrames` frames, starting at 0.
 */
import { spawn } from "node:child_process";

export interface TestVideo {
  readonly width: number;
  readonly height: number;
  /** Frames per second of the generated video. */
  readonly rate: number;
  /** The marker's value goes up by one every this many frames. Leave out for no marker. */
  readonly markerEveryFrames?: number;
  /** `[from, to)` in seconds: the picture below the marker row is white. */
  readonly flashes?: ReadonlyArray<readonly [number, number]>;
  /** Seconds at which the background switches between dark and mid grey. */
  readonly sceneChanges?: ReadonlyArray<number>;
  /**
   * `flat`: a plain dark background, for exact tests. `busy`: ffmpeg's moving
   * test picture with noise, which costs a decoder about what real video
   * does. Defaults to `flat`.
   */
  readonly background?: "flat" | "busy";
}

export interface TestAudio {
  /** `[from, to)` in seconds: a sine at `toneHz` sounds, at half of full scale. Silence otherwise. */
  readonly tones: ReadonlyArray<readonly [number, number]>;
  /** Defaults to 1000, the detector's default. */
  readonly toneHz?: number;
  /** Adds quiet noise under everything, so a lossy codec has something to encode. */
  readonly noise?: boolean;
}

export interface TestMedia {
  /** Seconds. */
  readonly duration: number;
  readonly video?: TestVideo;
  readonly audio?: TestAudio;
}

const GRID_COLUMNS = 32;
const GRID_ROWS = 18;

/** The lavfi filter graph that draws the video. */
export const testVideoGraph = (video: TestVideo): string => {
  const { width, height, rate } = video;
  const size = `${width}x${height}`;
  const cellHeight = Math.floor(height / GRID_ROWS);
  const column = (cell: number) => Math.floor((cell * width) / GRID_COLUMNS);
  const box = (x: number, y: number, w: number, h: number, color: string, enable?: string) =>
    `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${color}:t=fill${enable ? `:enable='${enable}'` : ""}`;
  const cell = (index: number, color: string, enable?: string) =>
    box(column(index), 0, column(index + 1) - column(index), cellHeight, color, enable);

  const steps: string[] = [];
  steps.push(
    video.background === "busy"
      ? `testsrc2=size=${size}:rate=${rate},noise=alls=12:allf=t`
      : `color=c=0x202020:size=${size}:rate=${rate}`,
  );
  const below = (color: string, enable: string) => box(0, cellHeight, width, height - cellHeight, color, enable);
  if (video.sceneChanges?.length) {
    // Mid grey while an odd number of the change times have passed.
    const passed = video.sceneChanges.map((t) => `gte(t,${t})`).join("+");
    steps.push(below("0x909090", `mod(${passed},2)`));
  }
  for (const [from, to] of video.flashes ?? []) steps.push(below("white", `gte(t,${from})*lt(t,${to})`));
  if (video.markerEveryFrames !== undefined) {
    // The whole top row black first, so a busy background cannot look like a marker.
    steps.push(box(0, 0, width, cellHeight, "black"));
    steps.push(cell(0, "white"), cell(11, "white"));
    for (let bit = 0; bit < 8; bit++) {
      // Cell 2 holds bit 7. `n` is the frame number.
      const every = video.markerEveryFrames * 2 ** (7 - bit);
      steps.push(cell(2 + bit, "white", `mod(floor(n/${every}),2)`));
    }
  }
  return steps.join(",");
};

/** The lavfi source that plays the sound: 48 kHz, as LiveKit's recordings are. */
export const testAudioGraph = (audio: TestAudio): string => {
  const hz = audio.toneHz ?? 1000;
  const on = audio.tones.map(([from, to]) => `gte(t,${from})*lt(t,${to})`).join("+") || "0";
  // random(0) is uniform in 0..1; this is noise at about -46 dB of full scale.
  const noise = audio.noise ? "+0.01*(random(0)-0.5)" : "";
  return `aevalsrc=exprs='0.5*sin(2*PI*${hz}*t)*(${on})${noise}':sample_rate=48000`;
};

export interface TestMediaEncoding {
  /** Defaults to `vp8` for a `.webm` path (a screen share) and `h264` otherwise (a camera or an OBS feed). */
  readonly video?: "h264" | "vp8";
  /**
   * Defaults by the path: `opus` for `.webm` and `.ogg` (what LiveKit
   * records), `pcm` for `.wav` and `.mkv` (exact samples, for exact tests),
   * `aac` otherwise.
   */
  readonly audio?: "aac" | "opus" | "pcm";
  /** Target video bitrate, e.g. `8M`. Defaults to a quality setting instead. */
  readonly videoBitrate?: string;
  /**
   * The x264 preset. Defaults to `ultrafast`, which is quick to make and to
   * decode; `veryfast` (OBS's default) costs a decoder about what a real
   * feed does, and is what the load measurements use.
   */
  readonly h264Preset?: string;
  readonly ffmpegPath?: string;
}

/** Writes the recording to `path`. The container is chosen by the path's ending. */
export const makeTestMedia = (path: string, media: TestMedia, encoding: TestMediaEncoding = {}): Promise<void> => {
  if (!media.video && !media.audio) return Promise.reject(new RangeError("test media needs video, audio or both"));
  const ending = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const args = ["-nostdin", "-hide_banner", "-loglevel", "error", "-y"];
  if (media.video) args.push("-f", "lavfi", "-i", testVideoGraph(media.video));
  if (media.audio) args.push("-f", "lavfi", "-i", testAudioGraph(media.audio));
  args.push("-t", String(media.duration));
  if (media.video) {
    const codec = encoding.video ?? (ending === "webm" ? "vp8" : "h264");
    const bitrate = encoding.videoBitrate;
    args.push(
      ...(codec === "vp8"
        ? ["-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", ...(bitrate ? ["-b:v", bitrate] : ["-crf", "10", "-b:v", "20M"])]
        : ["-c:v", "libx264", "-preset", encoding.h264Preset ?? "ultrafast", "-bf", "0", ...(bitrate ? ["-b:v", bitrate] : ["-crf", "18"])]),
      "-pix_fmt", "yuv420p", "-g", String(media.video.rate * 2),
    );
  }
  if (media.audio) {
    const codec = encoding.audio ?? (ending === "webm" || ending === "ogg" ? "opus" : ending === "wav" || ending === "mkv" ? "pcm" : "aac");
    args.push(
      ...(codec === "opus" ? ["-c:a", "libopus", "-b:a", "96k"] : codec === "pcm" ? ["-c:a", "pcm_s16le"] : ["-c:a", "aac", "-b:a", "128k"]),
      // Stereo, as recorded; the reader mixes it down.
      "-ac", "2",
    );
  }
  args.push(path);
  return new Promise((resolve, reject) => {
    const child = spawn(encoding.ffmpegPath ?? "ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg could not make ${path} (exit ${code}): ${stderr.trim().slice(-1500)}`)),
    );
  });
};
