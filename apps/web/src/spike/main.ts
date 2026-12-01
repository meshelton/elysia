/**
 * Phase 1 recording spike: join a LiveKit room with a token from the API and
 * publish a camera, a microphone and a screen share.
 *
 * Query parameters:
 *   api       API base URL (default: same origin)
 *   key       the spike access key
 *   room      room name (default "spike")
 *   identity  who you are (default random)
 *   source    "devices": real camera and mic (default)
 *             "clock": a generated camera picture and beeps that carry the
 *             time, for checking recordings against the clock
 *   fixed     "1" keeps the camera's resolution fixed and lets the frame rate
 *             drop instead when bandwidth is short
 *   dtx       "0" sends audio continuously instead of pausing during silence
 *   relay     "1" forces the connection through TURN
 *   auto      "1" joins on load and shares this tab without a click
 */
import {
  LocalAudioTrack,
  LocalVideoTrack,
  Room,
  RoomEvent,
  Track,
  type LocalTrackPublication,
  type VideoCodec,
} from "livekit-client";
import { drawStamp } from "./stamp.ts";

const params = new URLSearchParams(location.search);
const api = params.get("api") ?? location.origin;
const key = params.get("key") ?? "";
const roomName = params.get("room") ?? "spike";
const identity = params.get("identity") ?? `guest-${Math.random().toString(36).slice(2, 8)}`;
const source = params.get("source") === "clock" ? "clock" : "devices";
const relay = params.get("relay") === "1";
const fixed = params.get("fixed") === "1";
const dtx = params.get("dtx") !== "0";
const auto = params.get("auto") === "1";

interface SpikeState {
  state: "idle" | "joining" | "published" | "left" | "failed";
  identity: string;
  room: string;
  error?: string;
  tracks: Array<{ sid: string; source: string; kind: string; codec: string; width?: number; height?: number }>;
  /** How media reaches the server: the selected ICE candidate pair. */
  connection?: { localType: string; protocol: string; relayProtocol?: string; remotePort?: number };
}

const state: SpikeState = { state: "idle", identity, room: roomName, tracks: [] };
// The browser driver reads this.
(window as unknown as { spike: SpikeState }).spike = state;
const statusElement = document.querySelector<HTMLPreElement>("#status")!;
const render = () => (statusElement.textContent = JSON.stringify(state, null, 2));

// The strip at the top of the page carries the current time. A share of this
// tab records it.
const strip = document.querySelector<HTMLCanvasElement>("#stamp")!.getContext("2d")!;
const tickStrip = () => {
  drawStamp(strip, Date.now());
  requestAnimationFrame(tickStrip);
};
tickStrip();

/** A camera picture that is just the time stamp strip and a readable clock. */
const clockCamera = (): MediaStreamTrack => {
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 720;
  const full = canvas.getContext("2d")!;
  const top = document.createElement("canvas");
  top.width = 1280;
  top.height = 96;
  const stamp = top.getContext("2d")!;
  const draw = () => {
    const now = Date.now();
    full.fillStyle = "#203040";
    full.fillRect(0, 0, 1280, 720);
    drawStamp(stamp, now);
    full.drawImage(top, 0, 0);
    full.fillStyle = "#fff";
    full.font = "64px monospace";
    full.fillText(new Date(now).toISOString(), 60, 400);
    full.fillText(identity, 60, 500);
    requestAnimationFrame(draw);
  };
  draw();
  return canvas.captureStream(30).getVideoTracks()[0]!;
};

/**
 * A generated microphone: a short beep roughly once a second.
 *
 * It was meant to mark wall-clock seconds, but in the recordings the beeps
 * come 0.86 s apart, so it only proves that generated audio is recorded. It
 * is not a timing reference.
 */
const clockMicrophone = (): MediaStreamTrack => {
  const context = new AudioContext();
  const output = context.createMediaStreamDestination();
  const schedule = () => {
    const now = Date.now();
    const untilNextSecond = (1000 - (now % 1000)) / 1000;
    const oscillator = context.createOscillator();
    oscillator.frequency.value = 1000;
    oscillator.connect(output);
    oscillator.start(context.currentTime + untilNextSecond);
    oscillator.stop(context.currentTime + untilNextSecond + 0.06);
    setTimeout(schedule, untilNextSecond * 1000 + 200);
  };
  schedule();
  return output.stream.getAudioTracks()[0]!;
};

const describe = (publication: LocalTrackPublication) => ({
  sid: publication.trackSid,
  source: String(publication.source),
  kind: String(publication.kind),
  codec: publication.mimeType ?? "",
  width: publication.dimensions?.width,
  height: publication.dimensions?.height,
});

const selectedConnection = async (track: LocalVideoTrack): Promise<SpikeState["connection"]> => {
  const report = await track.getRTCStatsReport();
  if (!report) return undefined;
  const stats = [...report.values()];
  const pair = stats.find((s) => s.type === "candidate-pair" && s.nominated && s.state === "succeeded");
  const local = stats.find((s) => s.id === pair?.localCandidateId);
  const remote = stats.find((s) => s.id === pair?.remoteCandidateId);
  if (!local) return undefined;
  return {
    localType: local.candidateType,
    protocol: local.protocol,
    relayProtocol: local.relayProtocol,
    remotePort: remote?.port,
  };
};

const room = new Room({ adaptiveStream: false, dynacast: false });
room.on(RoomEvent.Disconnected, () => {
  state.state = state.state === "failed" ? "failed" : "left";
  render();
});

const join = async () => {
  state.state = "joining";
  render();
  const response = await fetch(`${api}/token`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-spike-key": key },
    body: JSON.stringify({ identity, room: roomName }),
  });
  if (!response.ok) throw new Error(`token request failed: ${response.status} ${await response.text()}`);
  const { token, url } = (await response.json()) as { token: string; url: string };

  await room.connect(url, token, relay ? { rtcConfig: { iceTransportPolicy: "relay" } } : {});

  // H.264 for the camera, so it is recorded as MP4 without transcoding.
  const camera: VideoCodec = "h264";
  // By default WebRTC starts small and grows the picture as it learns the
  // bandwidth. The recording is a copy of what was sent, so it changes size
  // too. "maintain-resolution" keeps one size from the first frame.
  const adaptation = fixed ? ({ degradationPreference: "maintain-resolution" } as const) : {};
  let cameraTrack: LocalVideoTrack;
  if (source === "clock") {
    cameraTrack = new LocalVideoTrack(clockCamera());
    await room.localParticipant.publishTrack(cameraTrack, {
      source: Track.Source.Camera,
      videoCodec: camera,
      simulcast: false,
      ...adaptation,
    });
    await room.localParticipant.publishTrack(new LocalAudioTrack(clockMicrophone()), {
      source: Track.Source.Microphone,
      dtx,
      red: dtx,
    });
  } else {
    const publication = await room.localParticipant.setCameraEnabled(true, undefined, {
      videoCodec: camera,
      simulcast: false,
      ...adaptation,
    });
    cameraTrack = publication!.track as LocalVideoTrack;
    await room.localParticipant.setMicrophoneEnabled(true, undefined, { dtx, red: dtx });
  }

  // Share this tab: it shows the time stamp strip, and needs no screen picker
  // when the browser is started with --auto-accept-this-tab-capture.
  const display = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 30 },
    audio: false,
    preferCurrentTab: true,
  } as DisplayMediaStreamOptions);
  await room.localParticipant.publishTrack(new LocalVideoTrack(display.getVideoTracks()[0]!), {
    source: Track.Source.ScreenShare,
    // VP8 on purpose, to see the WebM path next to the camera's MP4.
    videoCodec: "vp8",
    simulcast: false,
  });

  // Give ICE a moment to settle on its final candidate pair.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  state.connection = await selectedConnection(cameraTrack);
  state.tracks = [...room.localParticipant.trackPublications.values()].map(describe);
  state.state = "published";
  render();
};

const start = () =>
  join().catch((error: unknown) => {
    state.state = "failed";
    state.error = error instanceof Error ? error.message : String(error);
    render();
  });

document.querySelector("#join")!.addEventListener("click", start);
document.querySelector("#leave")!.addEventListener("click", () => void room.disconnect());
(window as unknown as { leave: () => Promise<void> }).leave = () => room.disconnect();

/** What each published track has actually sent so far, for the browser driver. */
(window as unknown as { sendStats: () => Promise<unknown> }).sendStats = async () =>
  Promise.all(
    [...room.localParticipant.trackPublications.values()].map(async (publication) => {
      const report = await publication.track?.getRTCStatsReport();
      const outbound = report ? [...report.values()].find((s) => s.type === "outbound-rtp") : undefined;
      return {
        source: String(publication.source),
        codec: publication.mimeType,
        bytesSent: outbound?.bytesSent ?? 0,
        framesEncoded: outbound?.framesEncoded,
        frameSize: outbound?.frameWidth ? `${outbound.frameWidth}x${outbound.frameHeight}` : undefined,
      };
    }),
  );
render();
if (auto) void start();
