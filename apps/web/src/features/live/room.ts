/**
 * The live room and the browser's cameras, as much of them as the page needs.
 *
 * The page talks to the media server and to `navigator.mediaDevices` only
 * through these two interfaces, so tests can stand in fakes (jsdom has no
 * WebRTC and no devices). There are two real rooms, and the API's join
 * answer says which is used (`backend.ts`): `livekitRoom.ts` for LiveKit and
 * `relay/` for the relay, which describes its tracks in LiveKit's words too
 * (`liveKitTrackOf`). `browserMedia.ts` has the real devices,
 * `testing/fakeRoom.ts` the fakes.
 */

/** One published track, as LiveKit describes it. */
export interface RoomTrack {
  readonly sid: string;
  /** LiveKit's source: `camera`, `microphone`, `screen_share` or `screen_share_audio`. */
  readonly source: string;
  /** The track's name. A capture card's is `gameTrackName(label)`. */
  readonly name: string;
  readonly muted: boolean;
  /**
   * Whether this browser has asked to receive the track. Nothing is received
   * until the page asks (`setSubscribed`). Always true for our own tracks.
   */
  readonly wanted: boolean;
  /** Whether there is media to show or play right now. */
  readonly ready: boolean;
}

/**
 * Someone in the room, or a feed from OBS, which LiveKit also counts as a
 * participant (`isFeedIdentity`; `feeds.ts` tells them apart).
 */
export interface RoomPerson {
  readonly identity: string;
  readonly name: string;
  readonly isLocal: boolean;
  readonly speaking: boolean;
  readonly tracks: ReadonlyArray<RoomTrack>;
}

/**
 * Why we are no longer in the room.
 * - left: we left.
 * - closed: the room was closed for everyone (the night was stopped).
 * - removed: an admin removed us.
 * - elsewhere: the same account joined from another tab or device.
 * - lost: the connection dropped and could not be recovered.
 */
export type EndReason = "left" | "closed" | "removed" | "elsewhere" | "lost";

export interface RoomState {
  readonly phase: "idle" | "connecting" | "connected" | "reconnecting" | "ended";
  /** Set when `phase` is `ended`. */
  readonly ended?: EndReason;
  /** Everyone in the room, ourselves first. Empty until connected. */
  readonly people: ReadonlyArray<RoomPerson>;
  /** The browser is holding back sound until the user clicks something. */
  readonly audioBlocked: boolean;
}

/** How a video track is captured and sent. See `publish.ts` for the values and why. */
export interface VideoPublishSettings {
  readonly videoCodec: "h264" | "vp8";
  readonly simulcast: boolean;
  readonly degradationPreference: "maintain-resolution" | "maintain-framerate" | "balanced";
  /** A second copy in another codec for viewers that lack the first. */
  readonly backupCodec: boolean;
  /** The most to ask the device for. A device that has less gives what it has. */
  readonly capture: { readonly width: number; readonly height: number; readonly frameRate: number };
  /** Bits per second. */
  readonly maxBitrate: number;
  readonly maxFramerate: number;
}

export interface CaptureCardSettings extends VideoPublishSettings {
  /** The track's name: `gameTrackName(label)`, which is what makes it a game feed. */
  readonly name: string;
}

export interface LiveRoom {
  /** The current state. The same object until something changes. */
  state(): RoomState;
  /** Listen for changes of state. Returns the function that stops listening. */
  on(listener: () => void): () => void;

  /** Rejects when the room cannot be reached. */
  connect(url: string, token: string): Promise<void>;
  disconnect(): Promise<void>;

  /**
   * Turn our camera on or off. Publishes it the first time; after that, off
   * and on keep the same published track. A different `deviceId` switches camera.
   */
  setCamera(on: boolean, deviceId: string | undefined, settings: VideoPublishSettings): Promise<void>;
  /** The same for the microphone. */
  setMicrophone(on: boolean, deviceId: string | undefined): Promise<void>;

  /** Publish a video input as a game feed: a second camera track under `settings.name`. */
  publishCaptureCard(deviceId: string, settings: CaptureCardSettings): Promise<void>;
  /** Ask the browser for a screen or window and publish it, with its sound when the browser gives any. */
  shareScreen(settings: VideoPublishSettings): Promise<void>;
  /** Stop one of our own game feeds, by its video track. A screen share's sound goes with it. */
  stopFeed(trackSid: string): Promise<void>;

  /** Start or stop receiving someone else's track. */
  setSubscribed(trackSid: string, subscribed: boolean): void;
  /** How loud someone is here, 0 to 1: their voice, or the sound of their screen share. */
  setVolume(identity: string, what: "voice" | "game", volume: number): void;
  /** Ask the browser to let sound play. Must be called from a click. */
  startAudio(): Promise<void>;

  /** Show a video track in an element. Returns the function that takes it out again. */
  attach(trackSid: string, element: HTMLVideoElement): () => void;
}

export interface Device {
  readonly id: string;
  readonly label: string;
}

export interface DeviceList {
  readonly cameras: ReadonlyArray<Device>;
  readonly microphones: ReadonlyArray<Device>;
  /** What the browser threw when asked for a camera, if it refused. */
  readonly cameraError?: unknown;
  readonly microphoneError?: unknown;
}

/** A camera picture shown before joining. Nothing is sent anywhere. */
export interface Preview {
  attach(element: HTMLVideoElement): () => void;
  stop(): void;
}

export interface Media {
  /** Ask for permission if needed, then list the cameras and microphones. Never rejects. */
  listDevices(): Promise<DeviceList>;
  /** Something was plugged in or unplugged. Returns the function that stops listening. */
  onDevicesChanged(listener: () => void): () => void;
  openPreview(cameraId: string): Promise<Preview>;
}
