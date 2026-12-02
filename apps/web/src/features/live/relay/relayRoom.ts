/**
 * The live room on the relay: the page's `LiveRoom`, built on the contract
 * in `packages/core/src/relay.ts` (D41) instead of on LiveKit.
 *
 * The parts:
 *
 *   signal.ts     the socket: requests, answers, notifications, resuming
 *   roomState.ts  who is in the room and what they publish, from the snapshot and the notifications
 *   media.ts      what is needed of the browser (WebRTC, devices, sound), as interfaces
 *   layers.ts     the sizes a picture is sent in, and which one a viewer asks for
 *   this file     joins them up: publishing, receiving, reconnecting, ending
 *
 * This file has the decisions and no browser calls, so it runs in tests
 * against a fake relay and a fake browser. `browser.ts` has the browser.
 */
import { GAME_TRACK_PREFIX, type RelaySource, type RelayTrack } from "@smash-clips/core";
import { CAMERA_PUBLISH } from "../publish.ts";
import type { EndReason, LiveRoom, RoomState, VideoPublishSettings } from "../room.ts";
import { cameraLayers, layerForWidth, singleLayer, SMALL_LAYER } from "./layers.ts";
import type {
  MediaEngine,
  MediaTransport,
  Receiver,
  RelayDeps,
  Sender,
  SendOptions,
  Sound,
  TrackTag,
  TransportState,
} from "./media.ts";
import { applyChange, emptyRoom, findTrack, peopleOf, type RelayRoomModel, type RoomChange } from "./roomState.ts";
import { type JoinAnswer, RelaySignal, SignalError, signalErrorCode, type SignalTimings } from "./signal.ts";

/** How a media connection that has stopped working is brought back. */
export interface IceTimings {
  /** A connection that says `disconnected` often mends itself; wait this long before stepping in. */
  readonly disconnectedMs: number;
  /** How long one ICE restart is given to connect before the next. */
  readonly waitMs: number;
  /** After this long without media, the room is lost. */
  readonly giveUpMs: number;
}

export const ICE_TIMINGS: IceTimings = { disconnectedMs: 3000, waitMs: 5000, giveUpMs: 20_000 };

export interface RelayRoomOptions {
  readonly signal?: Partial<SignalTimings>;
  readonly ice?: Partial<IceTimings>;
  /** How often a failed attempt to receive a track is made again, and how long to wait between tries. */
  readonly receiveRetries?: number;
  readonly receiveRetryMs?: number;
  readonly now?: () => number;
}

/** One of our own tracks. */
interface Published {
  /** The track's id on the relay. */
  readonly id: RelayTrack["id"];
  readonly tag: TrackTag;
  readonly sender: Sender;
  /** What the device gives us. Undefined while a camera is switched off, which is what turns its light off. */
  media: MediaStreamTrack | undefined;
  deviceId: string | undefined;
}

/** A track of someone else's that we are receiving. */
interface Watching {
  readonly track: RelayTrack;
  readonly receiver: Receiver;
  sound?: Sound;
  /** The simulcast layer last asked for. */
  layer?: number;
  /** How wide each element showing this track is drawn. */
  readonly widths: Map<HTMLVideoElement, number>;
}

/** A WebRTC transport, and whether it is being brought back. */
interface Link {
  transport: MediaTransport;
  recovering: boolean;
  /** Runs out when `disconnected` has lasted too long. */
  timer?: ReturnType<typeof setTimeout> | undefined;
  /** Wakes the recovery loop when the transport connects. */
  connected?: (() => void) | undefined;
}

/** Trying to receive again will not help for these. */
const NO_RETRY = new Set(["forbidden", "invalid", "not-found", "closed", "version", "unauthorized"]);

const notInRoom = () => new SignalError("closed", "not in the room");

export const createRelayRoom = (deps: RelayDeps, options: RelayRoomOptions = {}): LiveRoom => {
  const ice = { ...ICE_TIMINGS, ...options.ice };
  const receiveRetries = options.receiveRetries ?? 2;
  const receiveRetryMs = options.receiveRetryMs ?? 1000;
  const now = options.now ?? (() => Date.now());

  const listeners = new Set<() => void>();
  let phase: RoomState["phase"] = "idle";
  let ended: EndReason | undefined;
  let current: RoomState = { phase, people: [], audioBlocked: false };

  let signal: RelaySignal | undefined;
  let engine: MediaEngine | undefined;
  let model: RelayRoomModel | undefined;
  /** What our token allows, from the join answer. */
  let allowed: { publish: ReadonlyArray<RelaySource>; watch: boolean } = { publish: [], watch: false };
  let signalDown = false;
  let audioBlocked = false;
  let stopPageHide = () => {};

  /** The tracks of other people the page has asked for, and those that have arrived. */
  const wanted = new Set<string>();
  const ready = new Set<string>();
  const watching = new Map<string, Watching>();
  /** One queue per track, so asking and un-asking in a hurry happen in order. */
  const settling = new Map<string, Promise<void>>();
  /** 0 to 1, by `<peer id>|voice` or `<peer id>|game`. Anyone not here is at full volume. */
  const volumes = new Map<string, number>();

  const published = new Map<string, Published>();
  let cameraId: string | undefined;
  let microphoneId: string | undefined;
  /** What the relay said of a track we just published, until `publish` picks it up. */
  const described = new Map<string, RelayTrack>();
  const links: Partial<Record<"send" | "recv", Promise<Link>>> = {};
  const openLinks = new Set<Link>();

  const inRoom = () => phase === "connected" || phase === "reconnecting";

  const refresh = () => {
    current = {
      phase,
      ...(ended ? { ended } : {}),
      people: inRoom() && model ? peopleOf(model, { wanted, ready }) : [],
      audioBlocked: inRoom() && audioBlocked,
    };
    for (const listener of [...listeners]) listener();
  };

  /** Connected, unless the socket or a media connection is being brought back. */
  const updatePhase = () => {
    if (!inRoom()) return;
    const recovering = signalDown || [...openLinks].some((link) => link.recovering);
    const next = recovering ? "reconnecting" : "connected";
    if (next === phase) return;
    phase = next;
    refresh();
  };

  const signalOrThrow = (): RelaySignal => {
    if (signal === undefined || !inRoom()) throw notInRoom();
    return signal;
  };

  // ---- Leaving, one way or another -----------------------------------------------------

  /** Let go of everything. Runs once, whatever ended our stay. */
  const cleanUp = (reason: EndReason) => {
    if (phase === "ended" || phase === "idle") return;
    stopPageHide();
    for (const mine of published.values()) {
      mine.sender.close();
      mine.media?.stop();
    }
    for (const entry of watching.values()) {
      entry.sound?.stop();
      entry.receiver.close();
    }
    for (const link of openLinks) {
      clearTimeout(link.timer);
      link.connected?.();
      link.transport.close();
    }
    published.clear();
    watching.clear();
    openLinks.clear();
    wanted.clear();
    ready.clear();
    described.clear();
    cameraId = undefined;
    microphoneId = undefined;
    model = undefined;
    signalDown = false;
    phase = "ended";
    ended = reason;
    refresh();
  };

  /** Media cannot be brought back. Say so, and tell the relay we are gone rather than leave it holding our place. */
  const lose = () => {
    const leaving = signal;
    cleanUp("lost");
    void leaving?.leave();
  };

  // ---- The room's changes -----------------------------------------------------------------

  /** Stop receiving a track, here. The relay is told separately, when it does not already know. */
  const dropReceiver = (trackId: string) => {
    const entry = watching.get(trackId);
    if (entry === undefined) return;
    watching.delete(trackId);
    ready.delete(trackId);
    entry.sound?.stop();
    entry.receiver.close();
  };

  /** Apply one change to the room and let go of whatever it took away. */
  const change = (next: RoomChange) => {
    if (model === undefined) return;
    const after = applyChange(model, next);
    if (after === model) return;
    model = after;
    // A track that ended: the relay has closed its side of our consumer already.
    for (const trackId of [...watching.keys()]) if (!findTrack(after, trackId)) dropReceiver(trackId);
    for (const trackId of [...wanted]) if (!findTrack(after, trackId)) wanted.delete(trackId);
    // One of our own that the relay no longer has (a snapshot after a drop says so).
    for (const mine of [...published.values()]) {
      if (findTrack(after, mine.id)) continue;
      published.delete(mine.id);
      mine.sender.close();
      mine.media?.stop();
      if (cameraId === mine.id) cameraId = undefined;
      if (microphoneId === mine.id) microphoneId = undefined;
    }
    refresh();
  };

  const selfId = () => model?.selfId ?? "";
  const isPaused = (trackId: string) => (model && findTrack(model, trackId)?.paused) ?? false;

  // ---- Transports ---------------------------------------------------------------------------

  /** Bring a media connection back with ICE restarts, until it connects or has been gone too long. */
  const recover = async (link: Link) => {
    link.timer = undefined;
    if (link.recovering || !inRoom()) return;
    link.recovering = true;
    updatePhase();
    const startedAt = now();
    while (link.recovering && inRoom()) {
      if (now() - startedAt >= ice.giveUpMs) return lose();
      try {
        const { iceParameters } = await signalOrThrow().request("restartIce", { transportId: link.transport.id });
        await link.transport.restartIce(iceParameters);
      } catch (error) {
        const code = signalErrorCode(error);
        // Our stay ended some other way meanwhile.
        if (code === "closed") return;
        // The relay no longer has the transport: there is nothing to restart.
        if (code === "not-found") return lose();
        // Anything else (the relay is slow, the socket is being replaced): try again below.
      }
      if (!link.recovering) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ice.waitMs);
        link.connected = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      link.connected = undefined;
    }
  };

  const onLinkState = (link: Link, state: TransportState) => {
    if (!inRoom() || !openLinks.has(link)) return;
    if (state === "connected") {
      clearTimeout(link.timer);
      link.timer = undefined;
      link.recovering = false;
      link.connected?.();
      updatePhase();
    } else if (state === "disconnected") {
      link.timer ??= setTimeout(() => void recover(link), ice.disconnectedMs);
    } else if (state === "failed") {
      clearTimeout(link.timer);
      void recover(link);
    }
  };

  const makeLink = async (direction: "send" | "recv"): Promise<Link> => {
    const made = await signalOrThrow().request("createTransport", { direction });
    if (!inRoom() || engine === undefined) throw notInRoom();
    const link: Link = { recovering: false, transport: undefined as unknown as MediaTransport };
    link.transport = engine.createTransport(direction, made, {
      connect: async (dtlsParameters) => {
        await signalOrThrow().request("connectTransport", { transportId: made.transportId, dtlsParameters });
      },
      produce: async ({ kind, rtpParameters, tag }) => {
        const { track } = await signalOrThrow().request("produce", {
          transportId: made.transportId,
          kind,
          rtpParameters,
          source: tag.source,
          origin: tag.origin,
          ...(tag.label !== undefined ? { label: tag.label } : {}),
        });
        described.set(track.id, track);
        return track.id;
      },
      connectionState: (state) => onLinkState(link, state),
    });
    openLinks.add(link);
    return link;
  };

  /** The one transport for sending, or for receiving, made the first time it is needed. */
  const linkFor = (direction: "send" | "recv"): Promise<Link> => {
    const existing = links[direction];
    if (existing) return existing;
    const making = makeLink(direction);
    links[direction] = making;
    // A failed attempt is forgotten, so the next thing that needs the transport tries again.
    making.catch(() => {
      if (links[direction] === making) delete links[direction];
    });
    return making;
  };

  // ---- Publishing ---------------------------------------------------------------------------

  /** Publishing steps run one at a time, so two quick clicks cannot cross. */
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const next = turn.then(run, run);
    turn = next.catch(() => {});
    return next;
  };

  /** Refuse here what the relay would refuse, before a device is opened for nothing. */
  const mustBeAllowed = (source: RelaySource) => {
    signalOrThrow();
    if (!allowed.publish.includes(source)) throw new SignalError("forbidden", `not allowed to publish ${source}`);
  };

  /** Stop publishing one of our tracks for good. The relay first: if it refuses, nothing has changed. */
  const closeOwn = async (mine: Published) => {
    if (published.get(mine.id) !== mine) return;
    try {
      await signalOrThrow().request("closeTrack", { trackId: mine.id });
    } catch (error) {
      // Already gone on the relay is as good as closed.
      if (signalErrorCode(error) !== "not-found") throw error;
    }
    change({ type: "notification", event: "trackEnded", data: { peerId: selfId(), trackId: mine.id } });
  };

  const stopFeed = async (trackSid: string) => {
    const video = published.get(trackSid);
    if (video === undefined) return;
    // A screen share's sound goes with its picture. A person has one screen share at a time.
    const withIt =
      video.tag.origin === "screen" && video.tag.source === "game"
        ? [...published.values()].filter((mine) => mine.tag.origin === "screen" && mine.tag.source === "game-audio")
        : [];
    for (const mine of [video, ...withIt]) await closeOwn(mine);
  };

  /** Camera off, microphone muted. With `release` the device is let go too, which turns a camera's light off. */
  const switchOff = async (mine: Published, release: boolean) => {
    if (!isPaused(mine.id)) {
      mine.sender.pause();
      try {
        await signalOrThrow().request("pauseTrack", { trackId: mine.id });
      } catch (error) {
        mine.sender.resume();
        throw error;
      }
      change({ type: "notification", event: "trackPaused", data: { trackId: mine.id, paused: true } });
    }
    if (release && mine.media) {
      const media = mine.media;
      mine.media = undefined;
      await mine.sender.replaceTrack(null).catch(() => {});
      media.stop();
    }
  };

  const switchOn = async (mine: Published) => {
    if (!isPaused(mine.id)) return;
    await signalOrThrow().request("resumeTrack", { trackId: mine.id });
    mine.sender.resume();
    change({ type: "notification", event: "trackPaused", data: { trackId: mine.id, paused: false } });
  };

  /** A device that stops by itself: unplugged, or the browser's own "Stop sharing". */
  const watchForEnd = (mine: Published, media: MediaStreamTrack) => {
    media.addEventListener("ended", () => {
      if (mine.media !== media || published.get(mine.id) !== mine) return;
      const feed = mine.tag.source === "game" || mine.tag.source === "game-audio";
      void inTurn(() => (feed ? stopFeed(mine.id) : switchOff(mine, true))).catch(() => {});
    });
  };

  /** Publish a track. The device is let go again if that fails. */
  const publish = async (
    tag: TrackTag,
    media: MediaStreamTrack,
    deviceId: string | undefined,
    how: Omit<SendOptions, "track" | "tag">,
  ): Promise<Published> => {
    let sender: Sender | undefined;
    try {
      const link = await linkFor("send");
      sender = await link.transport.send({ track: media, tag, ...how });
      const track = described.get(sender.id);
      described.delete(sender.id);
      if (track === undefined || !inRoom()) throw notInRoom();
      const mine: Published = { id: track.id, tag, sender, media, deviceId };
      published.set(mine.id, mine);
      watchForEnd(mine, media);
      change({ type: "notification", event: "trackStarted", data: { track } });
      return mine;
    } catch (error) {
      sender?.close();
      media.stop();
      throw error;
    }
  };

  /** The elements showing one of our own tracks, by track id, each with the way to take the picture off it again. */
  const ownShown = new Map<string, Set<{ element: HTMLVideoElement; hide: () => void }>>();

  /** Make sure a published camera or microphone has a live device behind it, the one asked for. */
  const useDevice = async (mine: Published, deviceId: string | undefined, open: () => Promise<MediaStreamTrack>) => {
    const gone = mine.media === undefined || mine.media.readyState === "ended";
    const another = deviceId !== undefined && deviceId !== mine.deviceId;
    if (!gone && !another) return;
    const next = await open();
    try {
      // The same published track carries on from the new device; the relay is not told.
      await mine.sender.replaceTrack(next);
    } catch (error) {
      next.stop();
      throw error;
    }
    mine.media?.stop();
    mine.media = next;
    if (deviceId !== undefined) mine.deviceId = deviceId;
    watchForEnd(mine, next);
    // Our own picture of it is shown from the device, not from the relay: move every element to the new one.
    for (const shown of ownShown.get(mine.id) ?? []) {
      shown.hide();
      shown.hide = deps.playback.show(next, shown.element);
    }
  };

  const videoOptions = (settings: VideoPublishSettings, layers: SendOptions["layers"]) => ({
    ...(layers ? { layers } : {}),
    degradationPreference: settings.degradationPreference,
  });

  // ---- Receiving ------------------------------------------------------------------------------

  const volumeKey = (track: RelayTrack) => `${track.peerId}|${track.source === "mic" ? "voice" : "game"}`;

  /** Ask for the layer that suits how large a webcam is drawn. Only webcams are sent in more than one size. */
  const applyLayer = (entry: Watching) => {
    if (watching.get(entry.track.id) !== entry || entry.track.source !== "camera") return;
    const widest = entry.widths.size > 0 ? Math.max(...entry.widths.values()) : undefined;
    const layer = layerForWidth(widest, CAMERA_PUBLISH.capture.width);
    if (layer === entry.layer) return;
    entry.layer = layer;
    void Promise.resolve()
      .then(() => signalOrThrow().request("setPreferredLayers", { consumerId: entry.receiver.id, spatialLayer: layer }))
      .catch(() => {});
  };

  const startReceiving = async (track: RelayTrack) => {
    const link = await linkFor("recv");
    if (engine === undefined) throw notInRoom();
    const answer = await signalOrThrow().request("consume", {
      transportId: link.transport.id,
      trackId: track.id,
      rtpCapabilities: engine.receiveCapabilities(),
    });
    let receiver: Receiver | undefined;
    try {
      receiver = await link.transport.receive(answer);
      const entry: Watching = { track, receiver, widths: new Map() };
      if (track.source === "camera") {
        // Before the first packet flows: start on the small copy, and ask for
        // the full one only if the picture turns out to be drawn large.
        entry.layer = SMALL_LAYER;
        await signalOrThrow()
          .request("setPreferredLayers", { consumerId: answer.consumerId, spatialLayer: SMALL_LAYER })
          .catch(() => {});
      }
      // The relay makes consumers paused, so nothing is sent before we can take it.
      await signalOrThrow().request("resumeConsumer", { consumerId: answer.consumerId });
      if (answer.kind === "audio") {
        entry.sound = deps.playback.play(receiver.track);
        entry.sound.setVolume(volumes.get(volumeKey(track)) ?? 1);
      }
      watching.set(track.id, entry);
      ready.add(track.id);
      refresh();
    } catch (error) {
      receiver?.close();
      if (inRoom()) void signal?.request("closeConsumer", { consumerId: answer.consumerId }).catch(() => {});
      throw error;
    }
  };

  /** Make what we receive of one track match what the page asked for. */
  const settle = async (trackId: string) => {
    let failures = 0;
    while (inRoom() && model) {
      const track = findTrack(model, trackId);
      const want = wanted.has(trackId) && track !== undefined && allowed.watch;
      const entry = watching.get(trackId);
      if (want === (entry !== undefined)) return;
      if (!want || track === undefined) {
        dropReceiver(trackId);
        refresh();
        if (entry) await signal?.request("closeConsumer", { consumerId: entry.receiver.id }).catch(() => {});
        continue;
      }
      try {
        await startReceiving(track);
      } catch (error) {
        failures += 1;
        if (NO_RETRY.has(signalErrorCode(error) ?? "") || failures > receiveRetries) {
          // The track stays asked for and not ready: the page shows it as on its way.
          console.warn(`Could not receive track ${trackId}`, error);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, receiveRetryMs));
      }
    }
  };

  const settleSoon = (trackId: string) => {
    const next = (settling.get(trackId) ?? Promise.resolve()).then(() => settle(trackId)).catch(() => {});
    settling.set(trackId, next);
    void next.then(() => {
      if (settling.get(trackId) === next) settling.delete(trackId);
    });
  };

  // ---- The socket's news -----------------------------------------------------------------------

  const entered = (answer: JoinAnswer) => {
    allowed = { publish: answer.publish, watch: answer.watch };
    const snapshot: RoomChange = { event: "snapshot", data: { selfId: answer.peerId, room: answer.room } };
    if (model === undefined) model = applyChange(emptyRoom(answer.peerId), snapshot);
    else change(snapshot);
  };

  deps.playback.onBlocked((blocked) => {
    if (audioBlocked === blocked) return;
    audioBlocked = blocked;
    refresh();
  });

  return {
    state: () => current,
    on: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    connect: async (url, token) => {
      if (phase !== "idle") throw new Error("this room has already been used");
      phase = "connecting";
      refresh();
      const mine: RelaySignal = new RelaySignal({
        url,
        openSocket: deps.openSocket,
        ...(options.signal ? { timings: options.signal } : {}),
        ...(options.now ? { now: options.now } : {}),
        onNotification: (notification) => {
          if (signal === mine) change(notification);
        },
        onReconnecting: () => {
          if (signal !== mine) return;
          signalDown = true;
          updatePhase();
        },
        onResumed: (answer) => {
          if (signal !== mine) return;
          signalDown = false;
          // The room as it is now: whatever happened while the socket was away is in here.
          entered(answer);
          for (const trackId of wanted) settleSoon(trackId);
          updatePhase();
        },
        onEnded: (reason) => {
          if (signal === mine) cleanUp(reason);
        },
      });
      signal = mine;
      try {
        const answer = await mine.join(token);
        // The room is kept from this moment: notifications can arrive while the engine loads.
        entered(answer);
        const made = deps.createEngine();
        await made.load(answer.routerRtpCapabilities);
        if (signal !== mine || phase !== "connecting") throw notInRoom();
        engine = made;
        stopPageHide = deps.onPageHide(() => mine.leaveNow());
        phase = "connected";
        refresh();
      } catch (error) {
        if (signal === mine) signal = undefined;
        void mine.leave();
        model = undefined;
        if (phase === "connecting") {
          phase = "idle";
          refresh();
        }
        throw error;
      }
    },

    disconnect: async () => {
      await signal?.leave();
    },

    setCamera: (on, deviceId, settings) =>
      inTurn(async () => {
        const mine = cameraId === undefined ? undefined : published.get(cameraId);
        if (!on) {
          if (mine) await switchOff(mine, true);
          return;
        }
        const open = () => deps.capture.camera(deviceId, settings.capture);
        if (mine) {
          await useDevice(mine, deviceId, open);
          await switchOn(mine);
          return;
        }
        mustBeAllowed("camera");
        const tag: TrackTag = { source: "camera", origin: "device" };
        cameraId = (await publish(tag, await open(), deviceId, videoOptions(settings, cameraLayers(settings)))).id;
      }),

    setMicrophone: (on, deviceId) =>
      inTurn(async () => {
        const mine = microphoneId === undefined ? undefined : published.get(microphoneId);
        if (!on) {
          // The device is kept: muting and unmuting should be instant.
          if (mine) await switchOff(mine, false);
          return;
        }
        const open = () => deps.capture.microphone(deviceId);
        if (mine) {
          await useDevice(mine, deviceId, open);
          await switchOn(mine);
          return;
        }
        mustBeAllowed("mic");
        microphoneId = (await publish({ source: "mic", origin: "device" }, await open(), deviceId, {})).id;
      }),

    publishCaptureCard: (deviceId, settings) =>
      inTurn(async () => {
        mustBeAllowed("game");
        // The page names a capture card's track `game:<label>`; the relay is given the label itself.
        const label = settings.name.startsWith(GAME_TRACK_PREFIX)
          ? settings.name.slice(GAME_TRACK_PREFIX.length)
          : settings.name;
        const media = await deps.capture.camera(deviceId, settings.capture);
        const tag: TrackTag = { source: "game", origin: "device", ...(label ? { label } : {}) };
        await publish(tag, media, deviceId, videoOptions(settings, singleLayer(settings)));
      }),

    shareScreen: (settings) =>
      inTurn(async () => {
        mustBeAllowed("game");
        const screen = await deps.capture.screen(settings.capture);
        const made: Published[] = [];
        try {
          const video: TrackTag = { source: "game", origin: "screen" };
          made.push(await publish(video, screen.video, undefined, videoOptions(settings, singleLayer(settings))));
          if (screen.audio) {
            if (allowed.publish.includes("game-audio")) {
              // Game sound, not speech: two channels.
              made.push(await publish({ source: "game-audio", origin: "screen" }, screen.audio, undefined, { stereo: true }));
            } else {
              screen.audio.stop();
            }
          }
        } catch (error) {
          for (const mine of made) await closeOwn(mine).catch(() => {});
          screen.video.stop();
          screen.audio?.stop();
          throw error;
        }
      }),

    stopFeed: (trackSid) => inTurn(() => stopFeed(trackSid)),

    setSubscribed: (trackSid, subscribed) => {
      if (!inRoom() || published.has(trackSid)) return;
      if (subscribed === wanted.has(trackSid)) return;
      if (subscribed) wanted.add(trackSid);
      else wanted.delete(trackSid);
      refresh();
      settleSoon(trackSid);
    },

    setVolume: (identity, what, volume) => {
      volumes.set(`${identity}|${what}`, volume);
      for (const entry of watching.values()) {
        if (volumeKey(entry.track) === `${identity}|${what}`) entry.sound?.setVolume(volume);
      }
    },

    startAudio: () => deps.playback.unblock(),

    attach: (trackSid, element) => {
      const entry = watching.get(trackSid);
      const own = published.get(trackSid);
      if (own?.media) {
        // Remembered, so that a switch of device can carry the element over (`useDevice`).
        const shown = { element, hide: deps.playback.show(own.media, element) };
        const all = ownShown.get(trackSid) ?? new Set();
        ownShown.set(trackSid, all.add(shown));
        return () => {
          shown.hide();
          all.delete(shown);
          if (all.size === 0 && ownShown.get(trackSid) === all) ownShown.delete(trackSid);
        };
      }
      const media = entry?.receiver.track;
      if (!media) return () => {};
      const hide = deps.playback.show(media, element);
      if (entry === undefined) return hide;
      const stopWatching = deps.playback.watchWidth(element, (width) => {
        entry.widths.set(element, width);
        applyLayer(entry);
      });
      return () => {
        hide();
        stopWatching();
        entry.widths.delete(element);
        applyLayer(entry);
      };
    },
  };
};
