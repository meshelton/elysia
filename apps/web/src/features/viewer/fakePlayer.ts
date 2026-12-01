/**
 * A stand-in video for tests. It keeps a playhead and a play state and fires
 * the events a real video element fires, but time only moves when a test
 * moves it (`advance`).
 */
import type { Player, PlayerEvent } from "./player.ts";

export class FakePlayer implements Player {
  currentTime = 0;
  length: number | undefined;
  isPaused = true;
  playbackRate = 1;
  visible = true;
  /** Every time the player was told to seek, in order. */
  readonly seeks: number[] = [];
  private readonly listeners = new Set<(event: PlayerEvent) => void>();

  constructor(length?: number) {
    this.length = length;
  }

  time = () => this.currentTime;
  duration = () => this.length;
  paused = () => this.isPaused;
  rate = () => this.playbackRate;

  seek = (time: number) => {
    this.currentTime = Math.max(0, time);
    this.seeks.push(this.currentTime);
    this.emit("seeking");
    this.emit("seeked");
  };

  play = () => {
    if (!this.isPaused) return;
    this.isPaused = false;
    this.emit("play");
  };

  pause = () => {
    if (this.isPaused) return;
    this.isPaused = true;
    this.emit("pause");
  };

  setRate = (rate: number) => {
    if (rate === this.playbackRate) return;
    this.playbackRate = rate;
    this.emit("ratechange");
  };

  show = (visible: boolean) => {
    this.visible = visible;
  };

  on = (listener: (event: PlayerEvent) => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Let playback run on by `seconds`, as a playing video would. */
  advance(seconds: number) {
    this.currentTime += seconds;
    this.emit("timeupdate");
  }

  emit(event: PlayerEvent) {
    for (const listener of [...this.listeners]) listener(event);
  }
}
