/**
 * One playing video, as much of it as the viewer needs. The page talks to
 * videos only through this, so tests can stand in a fake (jsdom's media
 * elements do not play). `domPlayer` is the real one.
 */
export type PlayerEvent =
  | "play"
  | "pause"
  | "seeking"
  | "seeked"
  | "timeupdate"
  | "ratechange"
  | "loadedmetadata"
  /** Played to its end. */
  | "ended"
  /** The video could not be loaded or stopped loading: an expired link, or the network. */
  | "error";

export interface Player {
  /** The video's own playhead, in seconds. */
  time(): number;
  seek(time: number): void;
  /** Undefined until the video knows its length. */
  duration(): number | undefined;
  paused(): boolean;
  play(): void;
  pause(): void;
  rate(): number;
  setRate(rate: number): void;
  /** Hide the picture without unloading it (a camera with nothing to show at this moment). */
  show(visible: boolean): void;
  /** Listen for the video's events. Returns the function that stops listening. */
  on(listener: (event: PlayerEvent) => void): () => void;
}

export type CreatePlayer = (video: HTMLVideoElement) => Player;

const EVENTS: ReadonlyArray<PlayerEvent> = [
  "play",
  "pause",
  "seeking",
  "seeked",
  "timeupdate",
  "ratechange",
  "loadedmetadata",
  "ended",
  "error",
];

export const domPlayer: CreatePlayer = (video) => ({
  time: () => video.currentTime,
  seek: (time) => {
    video.currentTime = Math.max(0, time);
  },
  duration: () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined),
  paused: () => video.paused,
  play: () => {
    // Browsers reject play() when it is interrupted or not allowed yet; the
    // next sync or the user's next click tries again.
    void Promise.resolve(video.play()).catch(() => {});
  },
  pause: () => video.pause(),
  rate: () => video.playbackRate,
  setRate: (rate) => {
    video.playbackRate = rate;
  },
  show: (visible) => {
    video.style.visibility = visible ? "visible" : "hidden";
  },
  on: (listener) => {
    const handlers = EVENTS.map((event) => {
      const handler = () => listener(event);
      video.addEventListener(event, handler);
      return [event, handler] as const;
    });
    return () => handlers.forEach(([event, handler]) => video.removeEventListener(event, handler));
  },
});
