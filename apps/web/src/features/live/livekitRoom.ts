/**
 * The real room and devices, over `livekit-client`. Nothing here runs in
 * tests (jsdom has no WebRTC); the page's behaviour is tested against the
 * fakes, and this file is kept to calls and translation, with no decisions
 * of its own beyond the ones explained below.
 */
import {
  AudioPresets,
  createLocalScreenTracks,
  createLocalVideoTrack,
  DisconnectReason,
  type LocalTrack,
  type LocalVideoTrack,
  type Participant,
  type RemoteParticipant,
  type RemoteTrackPublication,
  Room,
  RoomEvent,
  Track,
  type TrackPublication,
  type TrackPublishOptions,
} from "livekit-client";
import { isFeedIdentity } from "@smash-clips/core";
import type {
  Device,
  DeviceList,
  EndReason,
  LiveRoom,
  Media,
  RoomPerson,
  RoomState,
  RoomTrack,
  VideoPublishSettings,
} from "./room.ts";

const endReason = (reason: DisconnectReason | undefined): EndReason => {
  if (reason === DisconnectReason.CLIENT_INITIATED) return "left";
  if (reason === DisconnectReason.ROOM_DELETED || reason === DisconnectReason.ROOM_CLOSED) return "closed";
  if (reason === DisconnectReason.PARTICIPANT_REMOVED) return "removed";
  if (reason === DisconnectReason.DUPLICATE_IDENTITY) return "elsewhere";
  return "lost";
};

const publishOptions = (settings: VideoPublishSettings): TrackPublishOptions => {
  const encoding = { maxBitrate: settings.maxBitrate, maxFramerate: settings.maxFramerate };
  return {
    videoCodec: settings.videoCodec,
    simulcast: settings.simulcast,
    degradationPreference: settings.degradationPreference,
    backupCodec: settings.backupCodec,
    // LiveKit reads one or the other depending on the track's source.
    videoEncoding: encoding,
    screenShareEncoding: encoding,
  };
};

const trackOf = (publication: TrackPublication, isLocal: boolean): RoomTrack => ({
  sid: publication.trackSid,
  source: publication.source,
  name: publication.trackName,
  muted: publication.isMuted,
  wanted: isLocal || (publication as RemoteTrackPublication).isDesired,
  ready: publication.track !== undefined && (isLocal || publication.isSubscribed),
});

const personOf = (participant: Participant, isLocal: boolean): RoomPerson => ({
  identity: participant.identity,
  name: participant.name || participant.identity,
  isLocal,
  speaking: participant.isSpeaking,
  tracks: [...participant.trackPublications.values()].map((publication) => trackOf(publication, isLocal)),
});

/** Every room event after which the state the page sees may be different. */
const REFRESH_ON = [
  RoomEvent.ParticipantConnected,
  RoomEvent.ParticipantDisconnected,
  RoomEvent.ParticipantNameChanged,
  RoomEvent.TrackPublished,
  RoomEvent.TrackUnpublished,
  RoomEvent.TrackSubscribed,
  RoomEvent.TrackUnsubscribed,
  RoomEvent.TrackSubscriptionStatusChanged,
  RoomEvent.TrackMuted,
  RoomEvent.TrackUnmuted,
  RoomEvent.LocalTrackPublished,
  RoomEvent.LocalTrackUnpublished,
  RoomEvent.ActiveSpeakersChanged,
  RoomEvent.AudioPlaybackStatusChanged,
] as const;

export const createLiveKitRoom = (): LiveRoom => {
  // No adaptive stream and no dynacast: every track is one fixed stream that
  // is recorded whether or not anyone here is watching it.
  const room = new Room({ adaptiveStream: false, dynacast: false });
  const listeners = new Set<() => void>();
  let phase: RoomState["phase"] = "idle";
  let ended: EndReason | undefined;
  let current: RoomState = { phase, people: [], audioBlocked: false };

  /**
   * Our webcam. Kept here because LiveKit's own camera switch
   * (`setCameraEnabled`) acts on "the first camera track", and a capture
   * card is a camera track too.
   */
  let camera: LocalVideoTrack | undefined;

  const refresh = () => {
    const inRoom = phase === "connected" || phase === "reconnecting";
    current = {
      phase,
      ...(ended ? { ended } : {}),
      people: inRoom
        ? [
            personOf(room.localParticipant, true),
            ...[...room.remoteParticipants.values()].map((participant) => personOf(participant, false)),
          ]
        : [],
      audioBlocked: inRoom && !room.canPlaybackAudio,
    };
    for (const listener of [...listeners]) listener();
  };

  const setPhase = (next: RoomState["phase"], reason?: EndReason) => {
    phase = next;
    ended = reason;
    refresh();
  };

  for (const event of REFRESH_ON) room.on(event, refresh);
  room.on(RoomEvent.Reconnecting, () => setPhase("reconnecting"));
  room.on(RoomEvent.SignalReconnecting, () => setPhase("reconnecting"));
  room.on(RoomEvent.Reconnected, () => setPhase("connected"));
  room.on(RoomEvent.Disconnected, (reason) => {
    camera = undefined;
    setPhase("ended", endReason(reason));
  });
  room.on(RoomEvent.LocalTrackUnpublished, (publication) => {
    if (publication.track === camera) camera = undefined;
  });
  // Sound plays through elements LiveKit makes; they need not be on the page.
  room.on(RoomEvent.TrackSubscribed, (track) => {
    if (track.kind === Track.Kind.Audio) track.attach();
  });
  room.on(RoomEvent.TrackUnsubscribed, (track) => {
    if (track.kind === Track.Kind.Audio) track.detach();
  });

  const findPublication = (trackSid: string): TrackPublication | undefined => {
    const local = [...room.localParticipant.trackPublications.values()].find((p) => p.trackSid === trackSid);
    if (local) return local;
    for (const participant of room.remoteParticipants.values()) {
      const found = participant.trackPublications.get(trackSid);
      if (found) return found;
    }
    return undefined;
  };

  /** Publish, and release the device again if publishing fails. */
  const publish = async (track: LocalTrack, options: TrackPublishOptions) => {
    try {
      await room.localParticipant.publishTrack(track, options);
    } catch (error) {
      track.stop();
      throw error;
    }
  };

  return {
    state: () => current,
    on: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    connect: async (url, token) => {
      setPhase("connecting");
      try {
        // Nothing is received until the page asks for it: see `subscriptionChanges`.
        await room.connect(url, token, { autoSubscribe: false });
        setPhase("connected");
      } catch (error) {
        setPhase("idle");
        throw error;
      }
    },

    disconnect: () => room.disconnect(),

    setCamera: async (on, deviceId, settings) => {
      if (!on) {
        // Muting a camera track also turns the camera's light off.
        await camera?.mute();
      } else if (camera) {
        if (deviceId !== undefined) await camera.setDeviceId({ exact: deviceId });
        await camera.unmute();
      } else {
        const track = await createLocalVideoTrack({
          ...(deviceId !== undefined ? { deviceId: { exact: deviceId } } : {}),
          resolution: settings.capture,
        });
        await publish(track, { ...publishOptions(settings), source: Track.Source.Camera });
        camera = track;
      }
      refresh();
    },

    setMicrophone: async (on, deviceId) => {
      const local = room.localParticipant;
      const published = local.getTrackPublication(Track.Source.Microphone) !== undefined;
      if (on && published && deviceId !== undefined) await room.switchActiveDevice("audioinput", deviceId);
      await local.setMicrophoneEnabled(on, on && deviceId !== undefined ? { deviceId: { exact: deviceId } } : undefined);
      refresh();
    },

    publishCaptureCard: async (deviceId, settings) => {
      const track = await createLocalVideoTrack({ deviceId: { exact: deviceId }, resolution: settings.capture });
      // A camera-source track with a `game:` name: that pair is what the server reads as a game feed.
      await publish(track, { ...publishOptions(settings), source: Track.Source.Camera, name: settings.name });
      refresh();
    },

    shareScreen: async (settings) => {
      // The browser decides whether sound is offered: a tab's, or the whole system's.
      const tracks = await createLocalScreenTracks({ audio: true, resolution: settings.capture });
      try {
        for (const track of tracks) {
          if (track.kind === Track.Kind.Video) {
            await publish(track, { ...publishOptions(settings), source: Track.Source.ScreenShare });
          } else {
            // Game sound, not speech: stereo, and sent continuously.
            await publish(track, {
              source: Track.Source.ScreenShareAudio,
              audioPreset: AudioPresets.musicStereo,
              dtx: false,
            });
          }
        }
      } catch (error) {
        for (const track of tracks) {
          await room.localParticipant.unpublishTrack(track, true).catch(() => {});
          track.stop();
        }
        throw error;
      }
      refresh();
    },

    stopFeed: async (trackSid) => {
      const local = room.localParticipant;
      const publications = [...local.trackPublications.values()];
      const video = publications.find((publication) => publication.trackSid === trackSid);
      if (!video?.track) return;
      const withIt =
        video.source === Track.Source.ScreenShare
          ? publications.filter((publication) => publication.source === Track.Source.ScreenShareAudio)
          : [];
      for (const publication of [video, ...withIt]) {
        if (publication.track) await local.unpublishTrack(publication.track, true);
      }
      refresh();
    },

    setSubscribed: (trackSid, subscribed) => {
      for (const participant of room.remoteParticipants.values()) {
        participant.trackPublications.get(trackSid)?.setSubscribed(subscribed);
      }
      refresh();
    },

    setVolume: (identity, what, volume) => {
      const participant = room.getParticipantByIdentity(identity) as RemoteParticipant | undefined;
      if (!participant || participant === (room.localParticipant as Participant)) return;
      // A game's sound is a screen share's audio, except from OBS: LiveKit
      // publishes that stream's sound as a microphone (docs/DECISIONS.md, D29).
      const voice = what === "voice" || isFeedIdentity(identity);
      participant.setVolume(volume, voice ? Track.Source.Microphone : Track.Source.ScreenShareAudio);
    },

    startAudio: async () => {
      await room.startAudio();
      refresh();
    },

    attach: (trackSid, element) => {
      const track = findPublication(trackSid)?.track;
      if (!track) return () => {};
      track.attach(element);
      return () => {
        track.detach(element);
      };
    },
  };
};

const describe = (devices: MediaDeviceInfo[], kind: MediaDeviceKind, word: string): Device[] =>
  devices
    // Before permission is given the browser lists devices with no id.
    .filter((device) => device.kind === kind && device.deviceId !== "")
    .map((device, index) => ({ id: device.deviceId, label: device.label || `${word} ${index + 1}` }));

/** Open a device for a moment, which is what makes the browser ask for permission. */
const ask = async (constraints: MediaStreamConstraints): Promise<unknown> => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    for (const track of stream.getTracks()) track.stop();
    return undefined;
  } catch (error) {
    return error;
  }
};

export const browserMedia: Media = {
  listDevices: async (): Promise<DeviceList> => {
    if (!navigator.mediaDevices?.getUserMedia) {
      // Browsers hide cameras from pages that are not served over HTTPS.
      const error = new DOMException("no media devices", "SecurityError");
      return { cameras: [], microphones: [], cameraError: error, microphoneError: error };
    }
    // Both at once is one permission prompt. If that fails, ask for each on
    // its own, so someone with no camera still gets their microphone.
    let cameraError: unknown;
    let microphoneError: unknown;
    if ((await ask({ audio: true, video: true })) !== undefined) {
      cameraError = await ask({ video: true });
      microphoneError = await ask({ audio: true });
    }
    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    const microphones = describe(devices, "audioinput", "Microphone");
    // Chrome lists the system default a second time under these ids.
    const named = microphones.filter((device) => device.id !== "default" && device.id !== "communications");
    return {
      cameras: describe(devices, "videoinput", "Camera"),
      microphones: named.length > 0 ? named : microphones,
      ...(cameraError !== undefined ? { cameraError } : {}),
      ...(microphoneError !== undefined ? { microphoneError } : {}),
    };
  },

  onDevicesChanged: (listener) => {
    const devices = navigator.mediaDevices;
    if (!devices) return () => {};
    devices.addEventListener("devicechange", listener);
    return () => devices.removeEventListener("devicechange", listener);
  },

  openPreview: async (cameraId) => {
    const track = await createLocalVideoTrack({ deviceId: { exact: cameraId } });
    return {
      attach: (element) => {
        track.attach(element);
        return () => {
          track.detach(element);
        };
      },
      stop: () => track.stop(),
    };
  },
};
