/**
 * The browser, for the relay room: mediasoup-client, the devices, sound and
 * pictures. Nothing here runs in tests (jsdom has no WebRTC); it is kept to
 * calls and translation, and the decisions are in `relayRoom.ts`.
 *
 * This is the only file that imports `mediasoup-client`. The page loads it
 * only when the API answers that the relay runs the room (`../backend.ts`).
 */
import { Device, type types } from "mediasoup-client";
import type {
  Capture,
  CaptureSize,
  MediaEngine,
  MediaTransport,
  Opaque,
  Playback,
  RelayDeps,
  TransportState,
} from "./media.ts";
import { openWebSocket } from "./webSocket.ts";

/** mediasoup-client's `Device` behind the room's own interface. */
export const createMediasoupEngine = (): MediaEngine => {
  const device = new Device();
  return {
    load: (routerRtpCapabilities) =>
      device.load({ routerRtpCapabilities: routerRtpCapabilities as types.RtpCapabilities }),

    receiveCapabilities: () => device.recvRtpCapabilities as unknown as Opaque,

    createTransport: (direction, made, handlers): MediaTransport => {
      const options: types.TransportOptions = {
        id: made.transportId,
        iceParameters: made.iceParameters as unknown as types.IceParameters,
        iceCandidates: made.iceCandidates as unknown as types.IceCandidate[],
        dtlsParameters: made.dtlsParameters as unknown as types.DtlsParameters,
      };
      const transport = direction === "send" ? device.createSendTransport(options) : device.createRecvTransport(options);
      transport.on("connect", ({ dtlsParameters }, done, failed) => {
        handlers.connect(dtlsParameters as unknown as Opaque).then(done, failed);
      });
      transport.on("connectionstatechange", (state) => handlers.connectionState(state as TransportState));
      if (direction === "send") {
        transport.on("produce", ({ kind, rtpParameters, appData }, done, failed) => {
          handlers
            .produce({
              kind: kind as "audio" | "video",
              rtpParameters: rtpParameters as unknown as Opaque,
              tag: appData["tag"] as Parameters<typeof handlers.produce>[0]["tag"],
            })
            .then((id) => done({ id }), failed);
        });
      }
      return {
        id: transport.id,

        send: async ({ track, tag, layers, degradationPreference, stereo }) => {
          const video = track.kind === "video";
          // The relay's router takes H.264 only; naming the codec keeps the browser from offering another first.
          const h264 = device.rtpCapabilities.codecs?.find((codec) => codec.mimeType.toLowerCase() === "video/h264");
          const producer = await transport.produce({
            track,
            ...(video && h264 ? { codec: h264 } : {}),
            ...(video && layers ? { encodings: layers.map((layer) => ({ ...layer })) } : {}),
            // Sound is sent continuously, silence included, so a recording has no holes (D38).
            ...(video ? {} : { codecOptions: { opusDtx: false, opusStereo: stereo === true } }),
            // The room opens and closes devices itself.
            stopTracks: false,
            appData: { tag },
          });
          const sender = producer.rtpSender;
          if (video && sender && degradationPreference) {
            // Chromium reads this from the sender's parameters. A browser that
            // does not know it ignores it, and the track is published all the same.
            const parameters = sender.getParameters();
            parameters.degradationPreference = degradationPreference;
            await sender.setParameters(parameters).catch(() => {});
          }
          return {
            id: producer.id,
            pause: () => producer.pause(),
            resume: () => producer.resume(),
            replaceTrack: (next) => producer.replaceTrack({ track: next }),
            close: () => producer.close(),
          };
        },

        receive: async (made) => {
          const consumer = await transport.consume({
            id: made.consumerId,
            producerId: made.trackId,
            kind: made.kind,
            rtpParameters: made.rtpParameters as unknown as types.RtpParameters,
          });
          return { id: consumer.id, track: consumer.track, close: () => consumer.close() };
        },

        restartIce: (iceParameters) =>
          transport.restartIce({ iceParameters: iceParameters as unknown as types.IceParameters }),

        close: () => transport.close(),
      };
    },
  };
};

const first = (tracks: MediaStreamTrack[], what: string): MediaStreamTrack => {
  const track = tracks[0];
  if (track === undefined) throw new DOMException(`no ${what} track`, "NotFoundError");
  return track;
};

const sized = (size: CaptureSize): MediaTrackConstraints => ({
  width: { ideal: size.width },
  height: { ideal: size.height },
  frameRate: { ideal: size.frameRate },
});

export const browserCapture: Capture = {
  camera: async (deviceId, size) => {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { ...(deviceId !== undefined ? { deviceId: { exact: deviceId } } : {}), ...sized(size) },
    });
    return first(stream.getVideoTracks(), "video");
  },

  microphone: async (deviceId) => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: deviceId !== undefined ? { deviceId: { exact: deviceId } } : true,
    });
    return first(stream.getAudioTracks(), "audio");
  },

  screen: async (size) => {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      // The name `errors.ts` knows for "this browser cannot share a screen".
      throw new DOMException("getDisplayMedia is not supported", "DeviceUnsupportedError");
    }
    // The browser decides whether sound is offered: a tab's, or the whole system's.
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: sized(size), audio: true });
    const audio = stream.getAudioTracks()[0];
    return { video: first(stream.getVideoTracks(), "video"), ...(audio ? { audio } : {}) };
  },
};

/** Sound through `<audio>` elements that are not on the page, pictures through the page's own `<video>`. */
export const createBrowserPlayback = (): Playback => {
  const playing = new Set<HTMLAudioElement>();
  let blocked = false;
  let tell: (blocked: boolean) => void = () => {};
  const setBlocked = (next: boolean) => {
    if (next === blocked) return;
    blocked = next;
    tell(next);
  };
  /** Start an element. A browser that wants a click first refuses with `NotAllowedError`. */
  const start = (element: HTMLAudioElement) =>
    element.play().then(
      () => true,
      (error: unknown) => {
        if (error instanceof DOMException && error.name === "NotAllowedError") setBlocked(true);
        return false;
      },
    );

  return {
    play: (track) => {
      const element = new Audio();
      element.srcObject = new MediaStream([track]);
      playing.add(element);
      void start(element);
      return {
        setVolume: (volume) => {
          element.volume = Math.min(1, Math.max(0, volume));
        },
        stop: () => {
          playing.delete(element);
          element.pause();
          element.srcObject = null;
        },
      };
    },

    unblock: async () => {
      const started = await Promise.all([...playing].map(start));
      if (started.every(Boolean)) setBlocked(false);
    },

    onBlocked: (listener) => {
      tell = listener;
    },

    show: (track, element) => {
      const stream = new MediaStream([track]);
      element.srcObject = stream;
      // The page's video elements are muted, so a browser lets them play without a click.
      void element.play().catch(() => {});
      return () => {
        if (element.srcObject === stream) element.srcObject = null;
      };
    },

    watchWidth: (element, listener) => {
      const report = () => listener(element.clientWidth * (window.devicePixelRatio || 1));
      report();
      if (typeof ResizeObserver === "undefined") return () => {};
      const observer = new ResizeObserver(report);
      observer.observe(element);
      return () => observer.disconnect();
    },
  };
};

export const browserRelayDeps = (): RelayDeps => ({
  openSocket: openWebSocket,
  createEngine: createMediasoupEngine,
  capture: browserCapture,
  playback: createBrowserPlayback(),
  onPageHide: (listener) => {
    window.addEventListener("pagehide", listener);
    return () => window.removeEventListener("pagehide", listener);
  },
});
