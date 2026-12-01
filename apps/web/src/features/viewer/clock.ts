/**
 * The session's one timeline. The game video on screen leads: the browser
 * plays it, and its playhead (plus its offset) is the session time. Cameras
 * follow it, each shifted by its own offset.
 *
 * This is plain code with no React in it; the components register videos
 * here and call `seek`, `play` and so on.
 */
import type { Player, PlayerEvent } from "./player.ts";
import { decideSync, mediaTime, sessionTime } from "./sync.ts";

interface Tracked {
  readonly player: Player;
  readonly offset: number;
}

export class SessionClock {
  private main: (Tracked & { readonly stop: () => void }) | undefined;
  private readonly cameras = new Map<string, Tracked>();
  private readonly listeners = new Set<() => void>();
  /** Remembered while no game video is attached (e.g. while switching game views). */
  private lastTime = 0;
  private resume = false;
  private currentRate = 1;
  /** "Play In to Out" stops here. */
  private stopAt: number | undefined;

  /** The current position on the session's timeline, in seconds. */
  time(): number {
    return this.main ? sessionTime(this.main.player.time(), this.main.offset) : this.lastTime;
  }

  /** The end of the game video on the session's timeline, once known. */
  duration(): number | undefined {
    const length = this.main?.player.duration();
    return length === undefined || !this.main ? undefined : sessionTime(length, this.main.offset);
  }

  paused(): boolean {
    return this.main ? this.main.player.paused() : true;
  }

  rate(): number {
    return this.currentRate;
  }

  /** Called on every change (time, play state, rate). Returns the function that stops listening. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Attach the game video. It starts where the timeline already is, so
   * switching between game views keeps the place and keeps playing.
   * Returns the function that detaches it.
   */
  attachMain(player: Player, offset: number): () => void {
    this.main?.stop();
    const stopListening = player.on((event) => this.onMainEvent(event));
    const entry = {
      player,
      offset,
      stop: () => {
        if (this.main !== entry) return;
        this.lastTime = this.time();
        this.resume = !player.paused();
        stopListening();
        this.main = undefined;
      },
    };
    const startAt = this.lastTime;
    this.main = entry;
    player.setRate(this.currentRate);
    if (startAt > 0 || offset !== 0) player.seek(mediaTime(startAt, offset));
    if (this.resume) player.play();
    this.resume = false;
    this.sync(true);
    this.notify();
    return entry.stop;
  }

  /** Attach a camera video. Returns the function that detaches it. */
  attachCamera(trackId: string, player: Player, offset: number): () => void {
    const entry = { player, offset };
    this.cameras.set(trackId, entry);
    player.setRate(this.currentRate);
    this.syncOne(entry, true);
    return () => {
      if (this.cameras.get(trackId) === entry) this.cameras.delete(trackId);
    };
  }

  seek(time: number): void {
    const target = Math.max(0, time);
    this.lastTime = target;
    // The cameras follow on the game video's "seeked" event, once it has landed.
    if (this.main) this.main.player.seek(mediaTime(target, this.main.offset));
    this.notify();
  }

  play(): void {
    this.main?.player.play();
  }

  pause(): void {
    this.main?.player.pause();
  }

  /** The play button and the space bar. Cancels a pending "Play In to Out" stop. */
  toggle(): void {
    this.stopAt = undefined;
    if (this.paused()) this.play();
    else this.pause();
  }

  /** Step by `seconds` (negative is back) and stay paused, to land on a frame. */
  step(seconds: number): void {
    this.pause();
    this.seek(this.time() + seconds);
  }

  /** Play from `from` and pause on reaching `to`. */
  playRange(from: number, to: number): void {
    this.seek(from);
    this.stopAt = to;
    this.play();
  }

  setRate(rate: number): void {
    this.currentRate = rate;
    this.main?.player.setRate(rate);
    for (const camera of this.cameras.values()) camera.player.setRate(rate);
    this.notify();
  }

  private onMainEvent(event: PlayerEvent): void {
    if (!this.main) return;
    if (event === "ratechange") {
      // The video's own controls can change the rate too.
      this.currentRate = this.main.player.rate();
      for (const camera of this.cameras.values()) camera.player.setRate(this.currentRate);
    } else if (event === "timeupdate") {
      this.sync(false);
      if (this.stopAt !== undefined && this.time() >= this.stopAt) {
        this.stopAt = undefined;
        this.pause();
      }
    } else if (event === "play" || event === "pause" || event === "seeked") {
      this.sync(true);
    }
    this.notify();
  }

  private sync(force: boolean): void {
    for (const camera of this.cameras.values()) this.syncOne(camera, force);
  }

  private syncOne(camera: Tracked, force: boolean): void {
    const decision = decideSync({
      target: mediaTime(this.time(), camera.offset),
      follower: { time: camera.player.time(), duration: camera.player.duration(), paused: camera.player.paused() },
      leaderPaused: this.paused(),
      force,
    });
    camera.player.show(decision.visible);
    if (decision.seekTo !== undefined) camera.player.seek(decision.seekTo);
    if (decision.set === "play") camera.player.play();
    if (decision.set === "pause") camera.player.pause();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
