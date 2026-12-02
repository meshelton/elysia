/**
 * Everything the relay room needs from the browser, as interfaces: WebRTC
 * (through mediasoup-client), cameras and screens, playing sound, showing
 * pictures. `browser.ts` has the real ones; tests pass fakes, because
 * neither jsdom nor Node has any of it.
 *
 * Values that belong to mediasoup (capabilities, ICE and DTLS parameters,
 * RTP parameters) pass through as they are, as in the contract.
 */
import type { RelayOrigin, RelaySource } from "@smash-clips/core";
import type { OpenSocket } from "./signal.ts";

/** A value mediasoup-client and mediasoup hand each other. Nobody here looks inside. */
export type Opaque = { readonly [key: string]: unknown };

/** What a track is, sent along with it so the relay can label it. */
export interface TrackTag {
  readonly source: RelaySource;
  readonly origin: RelayOrigin;
  /** What the person typed, for a capture card. */
  readonly label?: string;
}

/** One size of a picture that is sent in several sizes. The smallest comes first. */
export interface VideoLayer {
  readonly rid?: string;
  /** 1 is the picture as captured; 4 is a quarter of its width and height. */
  readonly scaleResolutionDownBy?: number;
  /** Bits per second. */
  readonly maxBitrate: number;
  readonly maxFramerate?: number;
}

export interface SendOptions {
  readonly track: MediaStreamTrack;
  readonly tag: TrackTag;
  /** A picture's sizes. One entry: no simulcast. Absent for sound. */
  readonly layers?: ReadonlyArray<VideoLayer>;
  /** What the browser gives up first when bandwidth is short. */
  readonly degradationPreference?: "maintain-resolution" | "maintain-framerate" | "balanced";
  /** Sound only: two channels, for a game's sound. A voice is sent in one. */
  readonly stereo?: boolean;
}

/** A track we are sending. */
export interface Sender {
  /** The relay's id for it: the track's id everywhere. */
  readonly id: string;
  /** Stop sending for now; the track stays published. */
  pause(): void;
  resume(): void;
  /** Send from another device, or from none (`null`), without publishing again. */
  replaceTrack(track: MediaStreamTrack | null): Promise<void>;
  close(): void;
}

/** A track we are receiving. */
export interface Receiver {
  readonly id: string;
  readonly track: MediaStreamTrack;
  close(): void;
}

export type TransportState = "new" | "connecting" | "connected" | "failed" | "disconnected" | "closed";

export interface TransportHandlers {
  /** mediasoup-client's `connect` event: pass the parameters to the relay. */
  connect(dtlsParameters: Opaque): Promise<void>;
  /** mediasoup-client's `produce` event (send transports only): tell the relay, answer the track's id. */
  produce(input: { kind: "audio" | "video"; rtpParameters: Opaque; tag: TrackTag }): Promise<string>;
  connectionState(state: TransportState): void;
}

export interface MediaTransport {
  readonly id: string;
  send(options: SendOptions): Promise<Sender>;
  receive(made: { consumerId: string; trackId: string; kind: "audio" | "video"; rtpParameters: Opaque }): Promise<Receiver>;
  restartIce(iceParameters: Opaque): Promise<void>;
  close(): void;
}

/** What `createTransport` on the relay answers. */
export interface TransportDescription {
  readonly transportId: string;
  readonly iceParameters: Opaque;
  readonly iceCandidates: ReadonlyArray<Opaque>;
  readonly dtlsParameters: Opaque;
}

/** mediasoup-client's `Device`, and no more of it than the room uses. */
export interface MediaEngine {
  /** Must be called once, with the router's capabilities from the join answer, before anything else. */
  load(routerRtpCapabilities: Opaque): Promise<void>;
  /** What this browser can receive, for the relay's `consume`. */
  receiveCapabilities(): Opaque;
  createTransport(direction: "send" | "recv", made: TransportDescription, handlers: TransportHandlers): MediaTransport;
}

export interface CaptureSize {
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
}

/** Opening cameras, microphones and screens. Each rejects with the browser's own error. */
export interface Capture {
  camera(deviceId: string | undefined, size: CaptureSize): Promise<MediaStreamTrack>;
  microphone(deviceId: string | undefined): Promise<MediaStreamTrack>;
  /** Asks the browser for a screen or window. `audio` is there when the browser offered sound and the user kept it. */
  screen(size: CaptureSize): Promise<{ video: MediaStreamTrack; audio?: MediaStreamTrack }>;
}

/** One sound that is playing. */
export interface Sound {
  /** 0 to 1. */
  setVolume(volume: number): void;
  stop(): void;
}

/** Playing what arrives. */
export interface Playback {
  /** Start playing a sound track. It needs no element on the page. */
  play(track: MediaStreamTrack): Sound;
  /** Ask the browser to let sound play. Must be called from a click. */
  unblock(): Promise<void>;
  /** Told whenever the browser starts or stops holding sound back. */
  onBlocked(listener: (blocked: boolean) => void): void;
  /** Show a video track in an element. Returns the function that takes it out again. */
  show(track: MediaStreamTrack, element: HTMLVideoElement): () => void;
  /**
   * Tell `listener` how wide an element is drawn, in device pixels, now and
   * whenever that changes. Returns the function that stops it.
   */
  watchWidth(element: HTMLVideoElement, listener: (width: number) => void): () => void;
}

export interface RelayDeps {
  readonly openSocket: OpenSocket;
  /** A new engine for each room. */
  readonly createEngine: () => MediaEngine;
  readonly capture: Capture;
  readonly playback: Playback;
  /** The page is being closed or left. Returns the function that stops listening. */
  readonly onPageHide: (listener: () => void) => () => void;
}
