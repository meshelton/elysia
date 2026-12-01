/**
 * The session's one timeline.
 *
 * While the game video has a picture for the current moment it leads: the
 * browser plays it, and its playhead (plus its offset) is the session time.
 * Cameras follow it, each shifted by its own offset.
 *
 * The game video does not cover every moment, though. A track's offset is
 * where it starts on the session's timeline, and a game feed that joined late
 * starts minutes in; a session can also have no game video at all. For those
 * moments the clock keeps time itself, from a timer, and every video follows.
 * It hands over to the game video as soon as the time is inside its range.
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

interface Main extends Tracked {
  readonly stop: () => void;
  /** Set when the video reported an error: it cannot lead until it is replaced. */
  broken: boolean;
}

export interface ClockOptions {
  /** The session's length in seconds, when known. The timeline never runs past it. */
  readonly length?: number | undefined;
  /** The time in milliseconds. Tests pass their own. */
  readonly now?: () => number;
  /** Call `tick` every `ms` milliseconds until the returned function is called. Tests pass their own. */
  readonly every?: (tick: () => void, ms: number) => () => void;
}

/** How often the clock moves the cameras while it keeps time itself; about as often as a video reports its time. */
const TICK_MS = 250;

/** A video that ends this close to the session's end is taken to end with it. */
const END_SLACK = 0.05;

export class SessionClock {
  private main: Main | undefined;
  private readonly cameras = new Map<string, Tracked>();
  private readonly listeners = new Set<() => void>();
  /** True while the game video leads. Otherwise the clock keeps time itself. */
  private led = false;
  /**
   * The session time. While the game video leads this is the last time it
   * reported, kept so the place survives the video failing or being swapped.
   */
  private ownTime = 0;
  /** Playing on the clock's own timer (only when the game video does not lead). */
  private ownPlaying = false;
  /** When `ownTime` was last brought up to date, in milliseconds. */
  private ownSince = 0;
  private stopTicking: (() => void) | undefined;
  /** Whether the game video was playing when it last said so. */
  private ledPlaying = false;
  /** Play as soon as a game video can lead again (it was playing when it was swapped or failed). */
  private resumeOnLead = false;
  private currentRate = 1;
  /** "Play In to Out" stops here. */
  private stopAt: number | undefined;
  private readonly length: number | undefined;
  private readonly now: () => number;
  private readonly every: (tick: () => void, ms: number) => () => void;

  constructor(options: ClockOptions = {}) {
    this.length = options.length !== undefined && options.length > 0 ? options.length : undefined;
    this.now = options.now ?? (() => performance.now());
    this.every =
      options.every ??
      ((tick, ms) => {
        const timer = setInterval(tick, ms);
        return () => clearInterval(timer);
      });
  }

  /** The current position on the session's timeline, in seconds. Never before the session's start. */
  time(): number {
    if (this.led && this.main) return Math.max(0, sessionTime(this.main.player.time(), this.main.offset));
    if (!this.ownPlaying) return this.ownTime;
    const moved = ((this.now() - this.ownSince) / 1000) * this.currentRate;
    return Math.min(this.ownTime + moved, this.duration() ?? Number.POSITIVE_INFINITY);
  }

  /** The end of the timeline, once known: the session's length or the game video's end, whichever is later. */
  duration(): number | undefined {
    const mainEnd = this.mainEnd();
    if (mainEnd === undefined) return this.length;
    return this.length === undefined ? mainEnd : Math.max(mainEnd, this.length);
  }

  paused(): boolean {
    return this.led && this.main ? this.main.player.paused() : !this.ownPlaying;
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
   * switching between game views (or reloading a video whose link expired)
   * keeps the place and keeps playing. Returns the function that detaches it.
   */
  attachMain(player: Player, offset: number): () => void {
    this.main?.stop();
    const stopListening = player.on((event) => this.onMainEvent(event));
    const entry: Main = {
      player,
      offset,
      broken: false,
      stop: () => {
        if (this.main !== entry) return;
        if (this.led) {
          this.ownTime = this.time();
          this.resumeOnLead = !player.paused();
          this.led = false;
        }
        stopListening();
        this.main = undefined;
      },
    };
    this.main = entry;
    player.setRate(this.currentRate);
    const time = this.time();
    if (this.canLead(time)) {
      this.lead(time, this.ownPlaying || this.resumeOnLead);
    } else {
      // Nothing to show at this moment (the feed starts later): stay out of the picture.
      player.show(false);
      if (this.resumeOnLead) this.keepTime(time, true);
    }
    this.sync(true);
    this.notify();
    return entry.stop;
  }

  /**
   * The game video was taken away and none replaces it (a layout with no
   * main picture was picked). If it was playing, playing goes on, on the
   * clock's own timer. Without this the clock would wait for a game video
   * to resume on, and the boxes would run on with nothing to follow.
   */
  carryOn(): void {
    if (this.main || !this.resumeOnLead) return;
    this.keepTime(this.ownTime, true);
    this.notify();
  }

  /** Attach a follower: a camera, or a game feed drawn as a box. Returns the function that detaches it. */
  attachCamera(trackId: string, player: Player, offset: number): () => void {
    const entry = { player, offset };
    this.cameras.set(trackId, entry);
    player.setRate(this.currentRate);
    this.syncOne(entry, true);
    return () => {
      if (this.cameras.get(trackId) === entry) this.cameras.delete(trackId);
    };
  }

  /** Jump to `time`. Cancels a pending "Play In to Out" stop: the user has gone somewhere else. */
  seek(time: number): void {
    this.stopAt = undefined;
    const target = Math.min(Math.max(0, time), this.duration() ?? Number.POSITIVE_INFINITY);
    const playing = !this.paused();
    if (this.main && this.canLead(target)) {
      if (this.led) {
        this.ownTime = target;
        // The cameras follow on the game video's "seeked" event, once it has landed.
        this.main.player.seek(mediaTime(target, this.main.offset));
      } else {
        this.lead(target, playing);
      }
    } else {
      this.keepTime(target, playing);
    }
    this.notify();
  }

  play(): void {
    if (this.led) {
      this.main?.player.play();
      return;
    }
    const end = this.duration();
    if (this.ownPlaying || (end !== undefined && this.ownTime >= end)) return;
    this.keepTime(this.ownTime, true);
    this.notify();
  }

  /** Stop playing. Cancels a pending "Play In to Out" stop, so a later play is not cut short at an old Out point. */
  pause(): void {
    this.stopAt = undefined;
    if (this.led) {
      this.main?.player.pause();
      return;
    }
    if (!this.ownPlaying) return;
    this.keepTime(this.time(), false);
    this.notify();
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
    // Time already kept at the old rate is counted before the rate changes.
    if (this.ownPlaying) this.keepTime(this.time(), true);
    this.currentRate = rate;
    this.main?.player.setRate(rate);
    for (const camera of this.cameras.values()) camera.player.setRate(rate);
    this.notify();
  }

  /** The end of the game video on the session's timeline, once it knows its length. */
  private mainEnd(): number | undefined {
    const length = this.main?.player.duration();
    return length === undefined || !this.main ? undefined : sessionTime(length, this.main.offset);
  }

  /** True when the game video has a picture for `time`, so it can lead there. */
  private canLead(time: number): boolean {
    if (!this.main || this.main.broken) return false;
    const end = this.mainEnd();
    return time >= this.main.offset && (end === undefined || time <= end);
  }

  /** Hand the timeline to the game video at `time`. */
  private lead(time: number, playing: boolean): void {
    const main = this.main;
    if (!main) return;
    this.stopTicking?.();
    this.stopTicking = undefined;
    this.ownPlaying = false;
    this.resumeOnLead = false;
    this.ownTime = time;
    // Set first: the video's events arrive during the calls below and must be taken as the leader's.
    this.led = true;
    main.player.show(true);
    const at = mediaTime(time, main.offset);
    // A video that is already there (a fresh one at its start) is not made to seek for nothing.
    if (Math.abs(main.player.time() - at) > 1e-9) main.player.seek(at);
    if (playing) main.player.play();
    this.sync(true);
  }

  /** Keep time on the clock's own timer from `time`, because no game video can lead there. */
  private keepTime(time: number, playing: boolean): void {
    const main = this.main;
    const wasLed = this.led;
    // Set first, so the pause below is not taken as the user pausing.
    this.led = false;
    this.ownTime = time;
    this.ownSince = this.now();
    this.ownPlaying = playing;
    this.resumeOnLead = false;
    if (main && wasLed) {
      main.player.pause();
      main.player.show(false);
    }
    if (playing && !this.stopTicking) this.stopTicking = this.every(() => this.tick(), TICK_MS);
    if (!playing) {
      this.stopTicking?.();
      this.stopTicking = undefined;
    }
    this.sync(true);
  }

  private tick(): void {
    if (!this.ownPlaying) return;
    const time = this.time();
    this.ownTime = time;
    this.ownSince = this.now();
    const end = this.duration();
    if (this.canLead(time)) {
      // The game video starts here: it takes over, and its own events drive things from now on.
      this.lead(time, true);
    } else if (end !== undefined && time >= end) {
      this.keepTime(end, false);
    } else {
      this.sync(false);
    }
    this.checkStop();
    this.notify();
  }

  private checkStop(): void {
    if (this.stopAt !== undefined && this.time() >= this.stopAt) {
      this.stopAt = undefined;
      this.pause();
    }
  }

  private onMainEvent(event: PlayerEvent): void {
    const main = this.main;
    if (!main) return;
    if (event === "ratechange") {
      // The video's own controls can change the rate too.
      if (this.ownPlaying) this.keepTime(this.time(), true);
      this.currentRate = main.player.rate();
      for (const camera of this.cameras.values()) camera.player.setRate(this.currentRate);
    } else if (event === "error") {
      // Its link expired or the network failed. Keep the place and whether it
      // was playing, for the video that replaces it (see `attachMain`).
      main.broken = true;
      if (this.led) {
        this.led = false;
        this.ownPlaying = false;
        this.resumeOnLead = this.ledPlaying;
        this.sync(true);
      }
    } else if (!this.led) {
      // Out of its range the game video stays still, whatever its own controls say.
      if (event === "play") main.player.pause();
    } else if (event === "timeupdate") {
      this.ownTime = this.time();
      this.sync(false);
      this.checkStop();
    } else if (event === "ended") {
      // The session goes on after the game video (cameras that ran longer): keep playing on the timer.
      const end = this.duration();
      const mainEnd = this.mainEnd();
      if (end !== undefined && mainEnd !== undefined && end > mainEnd + END_SLACK) this.keepTime(mainEnd + 1e-6, true);
    } else if (event === "play" || event === "pause" || event === "seeked") {
      this.ownTime = this.time();
      this.ledPlaying = !main.player.paused();
      // Paused from the video's own controls: an old Out point should not cut the next play short either.
      if (event === "pause") this.stopAt = undefined;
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
