// The page for `relay-media.mjs`: the room page's real relay room
// (mediasoup-client, real devices, real playback) with the least possible
// page around it. It does what `RoomView` does, with the same functions:
// asks for every camera and microphone and for the one game feed being
// watched, and puts every picture that is ready on the page.
import { cameraOf, gameFeeds, microphoneOf, peopleIn, subscriptionChanges } from "../src/features/live/feeds.ts";
import { CAMERA_PUBLISH, captureCardPublish, SCREEN_PUBLISH } from "../src/features/live/publish.ts";
import { createBrowserRelayRoom } from "../src/features/live/relay/index.ts";

const room = createBrowserRelayRoom();
let watched: string | undefined;
const pictures = new Map<string, { element: HTMLVideoElement; detach: () => void }>();
const phases: string[] = [];

/** The video tracks that should be on the page: cameras that are on, and the watched game feed. */
const wantedPictures = (): Map<string, number> => {
  const people = room.state().people;
  const wanted = new Map<string, number>();
  for (const person of peopleIn(people)) {
    const camera = cameraOf(person);
    // The camera strip's tiles are 180 pixels wide (`live.css`).
    if (camera && camera.ready && !camera.muted) wanted.set(camera.sid, 180);
  }
  const feed = gameFeeds(people).find((each) => each.id === watched);
  if (feed?.video.ready) wanted.set(feed.video.sid, 960);
  return wanted;
};

const render = () => {
  const wanted = wantedPictures();
  for (const [sid, picture] of pictures) {
    if (wanted.has(sid)) continue;
    picture.detach();
    picture.element.remove();
    pictures.delete(sid);
  }
  for (const [sid, width] of wanted) {
    if (pictures.has(sid)) continue;
    const element = document.createElement("video");
    element.muted = true;
    element.autoplay = true;
    element.playsInline = true;
    element.style.width = `${width}px`;
    element.dataset["track"] = sid;
    document.getElementById("pictures")!.append(element);
    pictures.set(sid, { element, detach: room.attach(sid, element) });
  }
};

const follow = () => {
  for (const change of subscriptionChanges(room.state().people, watched)) room.setSubscribed(change.sid, change.subscribed);
};

room.on(() => {
  const { phase } = room.state();
  if (phases.at(-1) !== phase) phases.push(phase);
  follow();
  render();
});

const harness = {
  join: (url: string, token: string) => room.connect(url, token),
  leave: () => room.disconnect(),
  camera: (on: boolean) => room.setCamera(on, undefined, CAMERA_PUBLISH),
  microphone: (on: boolean) => room.setMicrophone(on, undefined),
  captureCard: async (label: string) => {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const input = devices.find((device) => device.kind === "videoinput");
    if (!input) throw new Error("no video input");
    await room.publishCaptureCard(input.deviceId, captureCardPublish(label));
  },
  screen: () => room.shareScreen(SCREEN_PUBLISH),
  stopFeed: (id: string) => room.stopFeed(id),
  watch: (feedId: string | undefined) => {
    watched = feedId;
    follow();
    render();
  },
  /** Draw a picture at another width, as a larger layout would. */
  resize: (sid: string, width: number) => {
    const picture = pictures.get(sid);
    if (picture) picture.element.style.width = `${width}px`;
  },
  /** The room as the page reads it. */
  state: () => {
    const { phase, ended, people, audioBlocked } = room.state();
    return {
      phase,
      ended,
      audioBlocked,
      phases: [...phases],
      people: peopleIn(people).map((person) => ({
        identity: person.identity,
        name: person.name,
        isLocal: person.isLocal,
        speaking: person.speaking,
        camera: cameraOf(person),
        microphone: microphoneOf(person),
      })),
      feeds: gameFeeds(people).map((feed) => ({
        id: feed.id,
        label: feed.label,
        ownerName: feed.ownerName,
        mine: feed.mine,
        ready: feed.video.ready,
        audio: feed.audio?.sid,
      })),
    };
  },
  /** What is really on the page: each picture's decoded size and how far it has played. */
  pictures: () =>
    [...pictures].map(([sid, { element }]) => ({
      sid,
      width: element.videoWidth,
      height: element.videoHeight,
      drawn: element.clientWidth,
      time: element.currentTime,
      paused: element.paused,
    })),
};

export type Harness = typeof harness;
(window as unknown as { harness: Harness }).harness = harness;
