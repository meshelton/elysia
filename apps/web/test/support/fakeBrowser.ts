/**
 * A stand-in for the browser, for tests of the relay room: WebRTC, devices,
 * sound and pictures (`src/features/live/relay/media.ts`) with nothing
 * behind them. Everything the room does is written down, and tests make
 * the things happen that a browser would (a connection failing, a device
 * unplugged, sound held back).
 */
import type {
  Capture,
  CaptureSize,
  MediaEngine,
  MediaTransport,
  Opaque,
  Playback,
  Receiver,
  RelayDeps,
  Sender,
  SendOptions,
  Sound,
  TransportDescription,
  TransportHandlers,
  TransportState,
} from "../../src/features/live/relay/media.ts";
import type { OpenSocket } from "../../src/features/live/relay/signal.ts";
import { openWebSocket } from "../../src/features/live/relay/webSocket.ts";
import { WebSocket as NodeSocket } from "ws";

/** As much of a `MediaStreamTrack` as the room touches. */
export class FakeTrack extends EventTarget {
  readyState: "live" | "ended" = "live";
  constructor(
    readonly kind: "audio" | "video",
    /** Where it came from, e.g. `camera:cam-1`, `screen`, or `remote:<track id>`. */
    readonly from: string,
  ) {
    super();
  }
  stop() {
    this.readyState = "ended";
  }
  /** The device stops by itself: unplugged, or the browser's "Stop sharing". */
  end() {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
}

const asTrack = (track: FakeTrack) => track as unknown as MediaStreamTrack;
const asFake = (track: MediaStreamTrack | null) => track as unknown as FakeTrack | null;

export class FakeSender implements Sender {
  paused = false;
  closed = false;
  /** Every track this was given after the first, in order (`null`: none). */
  readonly replaced: Array<FakeTrack | null> = [];
  constructor(
    readonly id: string,
    readonly options: SendOptions,
  ) {}
  /** The track being sent now. */
  get track(): FakeTrack | null {
    return this.replaced.length > 0 ? this.replaced.at(-1)! : asFake(this.options.track);
  }
  pause() {
    this.paused = true;
  }
  resume() {
    this.paused = false;
  }
  async replaceTrack(track: MediaStreamTrack | null) {
    this.replaced.push(asFake(track));
  }
  close() {
    this.closed = true;
  }
}

export class FakeReceiver implements Receiver {
  closed = false;
  readonly media: FakeTrack;
  constructor(
    readonly id: string,
    readonly trackId: string,
    kind: "audio" | "video",
  ) {
    this.media = new FakeTrack(kind, `remote:${trackId}`);
  }
  get track() {
    return asTrack(this.media);
  }
  close() {
    this.closed = true;
  }
}

export class FakeTransport implements MediaTransport {
  readonly id: string;
  readonly senders: FakeSender[] = [];
  readonly receivers: FakeReceiver[] = [];
  /** The ICE parameters of every restart. */
  readonly restarts: Opaque[] = [];
  closed = false;
  private connected = false;

  constructor(
    readonly direction: "send" | "recv",
    readonly made: TransportDescription,
    private readonly handlers: TransportHandlers,
  ) {
    this.id = made.transportId;
  }

  /** As mediasoup-client does, the first use of a transport connects it. */
  private async connectOnce() {
    if (this.connected) return;
    this.connected = true;
    await this.handlers.connect({ role: "client", fingerprints: [] });
    this.handlers.connectionState("connected");
  }

  async send(options: SendOptions): Promise<Sender> {
    await this.connectOnce();
    const kind = asFake(options.track)!.kind;
    const id = await this.handlers.produce({ kind, rtpParameters: { fake: true }, tag: options.tag });
    const sender = new FakeSender(id, options);
    this.senders.push(sender);
    return sender;
  }

  async receive(made: { consumerId: string; trackId: string; kind: "audio" | "video" }): Promise<Receiver> {
    await this.connectOnce();
    const receiver = new FakeReceiver(made.consumerId, made.trackId, made.kind);
    this.receivers.push(receiver);
    return receiver;
  }

  async restartIce(iceParameters: Opaque) {
    this.restarts.push(iceParameters);
  }

  close() {
    this.closed = true;
  }

  /** The browser reports a change in the media connection. */
  setState(state: TransportState) {
    this.handlers.connectionState(state);
  }
}

export class FakeEngine implements MediaEngine {
  loaded: Opaque | undefined;
  readonly transports: FakeTransport[] = [];
  async load(routerRtpCapabilities: Opaque) {
    this.loaded = routerRtpCapabilities;
  }
  receiveCapabilities(): Opaque {
    return { codecs: ["fake"] };
  }
  createTransport(direction: "send" | "recv", made: TransportDescription, handlers: TransportHandlers) {
    const transport = new FakeTransport(direction, made, handlers);
    this.transports.push(transport);
    return transport;
  }
  transport(direction: "send" | "recv"): FakeTransport | undefined {
    return this.transports.find((transport) => transport.direction === direction);
  }
}

export class FakeCapture implements Capture {
  /** Every track handed out, in order. */
  readonly opened: FakeTrack[] = [];
  readonly sizes: CaptureSize[] = [];
  /** Whether a screen share comes with sound. */
  screenHasAudio = true;
  /** Make the next attempt to open anything reject with this, once. */
  failNext: unknown;

  private open(kind: "audio" | "video", from: string): MediaStreamTrack {
    if (this.failNext !== undefined) {
      const error = this.failNext;
      this.failNext = undefined;
      throw error;
    }
    const track = new FakeTrack(kind, from);
    this.opened.push(track);
    return asTrack(track);
  }

  camera = async (deviceId: string | undefined, size: CaptureSize) => {
    this.sizes.push(size);
    return this.open("video", `camera:${deviceId ?? "default"}`);
  };
  microphone = async (deviceId: string | undefined) => this.open("audio", `microphone:${deviceId ?? "default"}`);
  screen = async (size: CaptureSize) => {
    this.sizes.push(size);
    const video = this.open("video", "screen");
    return this.screenHasAudio ? { video, audio: this.open("audio", "screen") } : { video };
  };

  /** The tracks still open, by where they came from. */
  live(): string[] {
    return this.opened.filter((track) => track.readyState === "live").map((track) => track.from);
  }
}

export class FakeSound implements Sound {
  volume = 1;
  stopped = false;
  constructor(readonly track: FakeTrack) {}
  setVolume(volume: number) {
    this.volume = volume;
  }
  stop() {
    this.stopped = true;
  }
}

export class FakePlayback implements Playback {
  readonly sounds: FakeSound[] = [];
  /** What is on the page now: an element and the track it shows. */
  readonly shown = new Map<HTMLVideoElement, FakeTrack>();
  unblocked = 0;
  private tell: (blocked: boolean) => void = () => {};
  private readonly widths = new Map<HTMLVideoElement, (width: number) => void>();

  play(track: MediaStreamTrack) {
    const sound = new FakeSound(asFake(track)!);
    this.sounds.push(sound);
    return sound;
  }
  async unblock() {
    this.unblocked += 1;
    this.tell(false);
  }
  onBlocked(listener: (blocked: boolean) => void) {
    this.tell = listener;
  }
  show(track: MediaStreamTrack, element: HTMLVideoElement) {
    this.shown.set(element, asFake(track)!);
    return () => {
      this.shown.delete(element);
    };
  }
  watchWidth(element: HTMLVideoElement, listener: (width: number) => void) {
    this.widths.set(element, listener);
    return () => {
      this.widths.delete(element);
    };
  }

  /** The browser holds sound back until a click. */
  block() {
    this.tell(true);
  }
  /** An element is laid out this wide, in device pixels. */
  setWidth(element: HTMLVideoElement, width: number) {
    this.widths.get(element)?.(width);
  }
  /** The sounds that are playing, by the remote track they play. */
  playing(): FakeSound[] {
    return this.sounds.filter((sound) => !sound.stopped);
  }
}

/** A `<video>` that is only ever compared with itself. */
export const fakeElement = (): HTMLVideoElement => ({}) as HTMLVideoElement;

export interface FakeBrowser {
  readonly deps: RelayDeps;
  readonly engine: FakeEngine;
  readonly capture: FakeCapture;
  readonly playback: FakePlayback;
  /** The page is closed or left. */
  hide(): void;
}

/**
 * A socket for tests that run in jsdom. There the global `WebSocket` is
 * still Node's, but `Event` is jsdom's, and Node's socket cannot dispatch
 * its own events; the `ws` package's client has no such trouble.
 */
export const openNodeSocket: OpenSocket = (url, handlers) => {
  const socket = new NodeSocket(url);
  let gone = false;
  const close = () => {
    if (gone) return;
    gone = true;
    handlers.close();
  };
  socket.on("open", () => handlers.open());
  socket.on("message", (data, isBinary) => {
    if (!isBinary) handlers.message(String(data));
  });
  socket.on("close", close);
  socket.on("error", close);
  return { send: (text) => socket.send(text), close: () => socket.close() };
};

/**
 * One browser tab's worth of fakes. Sockets are real ones to the fake
 * relay: the page's own `openWebSocket` unless another is given.
 */
export const fakeBrowser = (openSocket: OpenSocket = openWebSocket): FakeBrowser => {
  const engine = new FakeEngine();
  const capture = new FakeCapture();
  const playback = new FakePlayback();
  const hiding = new Set<() => void>();
  return {
    engine,
    capture,
    playback,
    hide: () => {
      for (const listener of [...hiding]) listener();
    },
    deps: {
      openSocket,
      createEngine: () => engine,
      capture,
      playback,
      onPageHide: (listener) => {
        hiding.add(listener);
        return () => {
          hiding.delete(listener);
        };
      },
    },
  };
};
