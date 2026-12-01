/**
 * Stand-ins for the room and the devices, for tests. The fake room keeps
 * the same state the real one reports and records every call, but nothing
 * happens until a test makes it happen (`join`, `publish`, `end`, ...).
 */
import type {
  CaptureCardSettings,
  DeviceList,
  EndReason,
  LiveRoom,
  Media,
  Preview,
  RoomPerson,
  RoomState,
  RoomTrack,
  VideoPublishSettings,
} from "../room.ts";

export type FakeCall =
  | { readonly method: "connect"; readonly url: string; readonly token: string }
  | { readonly method: "disconnect" }
  | {
      readonly method: "setCamera";
      readonly on: boolean;
      readonly deviceId: string | undefined;
      readonly settings: VideoPublishSettings;
    }
  | { readonly method: "setMicrophone"; readonly on: boolean; readonly deviceId: string | undefined }
  | { readonly method: "publishCaptureCard"; readonly deviceId: string; readonly settings: CaptureCardSettings }
  | { readonly method: "shareScreen"; readonly settings: VideoPublishSettings }
  | { readonly method: "stopFeed"; readonly trackSid: string }
  | { readonly method: "setSubscribed"; readonly trackSid: string; readonly subscribed: boolean }
  | {
      readonly method: "setVolume";
      readonly identity: string;
      readonly what: "voice" | "game";
      readonly volume: number;
    }
  | { readonly method: "startAudio" }
  | { readonly method: "attach"; readonly trackSid: string }
  | { readonly method: "detach"; readonly trackSid: string };

export class FakeRoom implements LiveRoom {
  readonly calls: FakeCall[] = [];
  /** Make the next call of a method reject with this, once. */
  readonly failNext: Partial<Record<FakeCall["method"], unknown>> = {};
  /** Whether a screen share comes with sound, as a browser may or may not offer. */
  screenHasAudio = true;

  private current: RoomState = { phase: "idle", people: [], audioBlocked: false };
  private readonly listeners = new Set<() => void>();
  private nextSid = 1;

  constructor(private readonly me: { identity: string; name: string } = { identity: "me", name: "Me" }) {}

  state = () => this.current;

  on = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  connect = async (url: string, token: string) => {
    this.calls.push({ method: "connect", url, token });
    this.maybeFail("connect");
    this.set({
      phase: "connected",
      people: [{ ...this.me, isLocal: true, speaking: false, tracks: [] }],
    });
  };

  disconnect = async () => {
    this.calls.push({ method: "disconnect" });
    if (this.current.phase !== "idle" && this.current.phase !== "ended") this.end("left");
  };

  setCamera = async (on: boolean, deviceId: string | undefined, settings: VideoPublishSettings) => {
    this.calls.push({ method: "setCamera", on, deviceId, settings });
    this.maybeFail("setCamera");
    this.setLocalTrack("camera", "", on);
  };

  setMicrophone = async (on: boolean, deviceId: string | undefined) => {
    this.calls.push({ method: "setMicrophone", on, deviceId });
    this.maybeFail("setMicrophone");
    this.setLocalTrack("microphone", "", on);
  };

  publishCaptureCard = async (deviceId: string, settings: CaptureCardSettings) => {
    this.calls.push({ method: "publishCaptureCard", deviceId, settings });
    this.maybeFail("publishCaptureCard");
    this.publish(this.me.identity, { source: "camera", name: settings.name });
  };

  shareScreen = async (settings: VideoPublishSettings) => {
    this.calls.push({ method: "shareScreen", settings });
    this.maybeFail("shareScreen");
    this.publish(this.me.identity, { source: "screen_share" });
    if (this.screenHasAudio) this.publish(this.me.identity, { source: "screen_share_audio" });
  };

  stopFeed = async (trackSid: string) => {
    this.calls.push({ method: "stopFeed", trackSid });
    const mine = this.person(this.me.identity);
    const screen = mine?.tracks.find((track) => track.sid === trackSid)?.source === "screen_share";
    this.updatePerson(this.me.identity, (person) => ({
      ...person,
      tracks: person.tracks.filter(
        (track) => track.sid !== trackSid && !(screen && track.source === "screen_share_audio"),
      ),
    }));
  };

  setSubscribed = (trackSid: string, subscribed: boolean) => {
    this.calls.push({ method: "setSubscribed", trackSid, subscribed });
    this.set({
      people: this.current.people.map((person) => ({
        ...person,
        tracks: person.tracks.map((track) =>
          track.sid === trackSid ? { ...track, wanted: subscribed, ready: subscribed } : track,
        ),
      })),
    });
  };

  setVolume = (identity: string, what: "voice" | "game", volume: number) => {
    this.calls.push({ method: "setVolume", identity, what, volume });
  };

  startAudio = async () => {
    this.calls.push({ method: "startAudio" });
    this.set({ audioBlocked: false });
  };

  attach = (trackSid: string, _element: HTMLVideoElement) => {
    this.calls.push({ method: "attach", trackSid });
    return () => {
      this.calls.push({ method: "detach", trackSid });
    };
  };

  // What tests do to the room.

  /** Someone else comes in. */
  join(identity: string, name: string) {
    this.set({ people: [...this.current.people, { identity, name, isLocal: false, speaking: false, tracks: [] }] });
  }

  /** Someone publishes a track. Returns its sid. Other people's tracks start unsubscribed, as in the real room. */
  publish(identity: string, track: { source: string; name?: string; muted?: boolean }): string {
    const sid = `TR_${this.nextSid++}`;
    const isLocal = identity === this.me.identity;
    const made: RoomTrack = {
      sid,
      source: track.source,
      name: track.name ?? "",
      muted: track.muted ?? false,
      wanted: isLocal,
      ready: isLocal,
    };
    this.updatePerson(identity, (person) => ({ ...person, tracks: [...person.tracks, made] }));
    return sid;
  }

  unpublish(trackSid: string) {
    this.set({
      people: this.current.people.map((person) => ({
        ...person,
        tracks: person.tracks.filter((track) => track.sid !== trackSid),
      })),
    });
  }

  /** The connection drops and LiveKit starts trying again, or it comes back. */
  setReconnecting(reconnecting: boolean) {
    this.set({ phase: reconnecting ? "reconnecting" : "connected" });
  }

  blockAudio() {
    this.set({ audioBlocked: true });
  }

  /** We are out of the room, for this reason. */
  end(reason: EndReason) {
    this.set({ phase: "ended", ended: reason, people: [] });
  }

  callsOf<M extends FakeCall["method"]>(method: M): Array<Extract<FakeCall, { method: M }>> {
    return this.calls.filter((call): call is Extract<FakeCall, { method: M }> => call.method === method);
  }

  private person(identity: string): RoomPerson | undefined {
    return this.current.people.find((person) => person.identity === identity);
  }

  private updatePerson(identity: string, change: (person: RoomPerson) => RoomPerson) {
    if (!this.person(identity)) throw new Error(`FakeRoom: nobody called ${identity} is in the room`);
    this.set({
      people: this.current.people.map((person) => (person.identity === identity ? change(person) : person)),
    });
  }

  /** Our camera or microphone: published the first time it is turned on, muted and unmuted after that. */
  private setLocalTrack(source: string, name: string, on: boolean) {
    const existing = this.person(this.me.identity)?.tracks.find(
      (track) => track.source === source && track.name === name,
    );
    if (!existing) {
      if (on) this.publish(this.me.identity, { source, name });
      return;
    }
    this.updatePerson(this.me.identity, (person) => ({
      ...person,
      tracks: person.tracks.map((track) => (track === existing ? { ...track, muted: !on } : track)),
    }));
  }

  private maybeFail(method: FakeCall["method"]) {
    if (!(method in this.failNext)) return;
    const error = this.failNext[method];
    delete this.failNext[method];
    throw error;
  }

  private set(change: Partial<RoomState>) {
    this.current = { ...this.current, ...change };
    for (const listener of [...this.listeners]) listener();
  }
}

export class FakeMedia implements Media {
  devices: DeviceList;
  /** The camera ids previews were opened for, in order. */
  readonly previews: string[] = [];
  /** How many of those previews have been stopped. */
  stopped = 0;
  listed = 0;
  private readonly listeners = new Set<() => void>();

  constructor(devices?: DeviceList) {
    this.devices = devices ?? {
      cameras: [
        { id: "cam-1", label: "Webcam" },
        { id: "cam-2", label: "Capture card" },
      ],
      microphones: [{ id: "mic-1", label: "Headset" }],
    };
  }

  listDevices = async () => {
    this.listed += 1;
    return this.devices;
  };

  onDevicesChanged = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  openPreview = async (cameraId: string): Promise<Preview> => {
    this.previews.push(cameraId);
    return {
      attach: () => () => {},
      stop: () => {
        this.stopped += 1;
      },
    };
  };

  /** Something is plugged in or unplugged. */
  change(devices: DeviceList) {
    this.devices = devices;
    for (const listener of [...this.listeners]) listener();
  }
}
