// @vitest-environment jsdom
import { feedIdentity, gameTrackName, type LiveJoin, obsFeedKey, RELAY_PROTOCOL_VERSION } from "@smash-clips/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NotFound, ServiceUnavailable } from "effect/http-api/HttpApiError";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { roomFor } from "../src/features/live/backend.ts";
import { type LiveDeps, LiveView } from "../src/features/live/LiveView.tsx";
import { FakeMedia, FakeRoom } from "../src/features/live/testing/fakeRoom.ts";

// The page calls `run((api) => api.live.status())`; here `api` is this object of mocks.
const api = vi.hoisted(() => ({
  account: { me: vi.fn() },
  live: {
    status: vi.fn(),
    join: vi.fn(),
    clipThat: vi.fn(),
    startMatch: vi.fn(),
    endMatch: vi.fn(),
    obsFeed: vi.fn(),
  },
  liveAdmin: { end: vi.fn() },
  sessions: { get: vi.fn() },
}));
vi.mock("../src/api.ts", () => ({ run: (call: (client: typeof api) => unknown) => call(api) }));

const sam = { id: "u-sam", name: "Sam", email: "sam@example.com", role: "admin" };
const kim = { id: "u-kim", name: "Kim", email: "kim@example.com", role: "member" };
const session = { id: "5f0c1c5e-0000-4000-8000-000000000001", title: "Tuesday", startedAt: "2026-12-01T20:00:00.000Z" };
const joined = { url: "wss://media.example/rtc", token: "token-123", room: "night" };
const match = { id: "5f0c1c5e-0000-4000-8000-0000000000aa", sessionId: session.id, startedAt: 600 };

let room: FakeRoom;
let media: FakeMedia;
/** The companion links the page opened. */
let opened: string[];
/** The page's clock: 1 minute 5 seconds into the match above. */
let clock: number;

const deps = (more: Partial<LiveDeps> = {}): LiveDeps => ({
  media,
  createRoom: () => room,
  // Long enough that a test only sees a second status check when it asks for one.
  pollMs: 60_000,
  now: () => clock,
  openLink: (link) => void opened.push(link),
  ...more,
});

const open = (more: Partial<LiveDeps> = {}) => {
  const user = userEvent.setup();
  const view = render(
    <MemoryRouter>
      <LiveView deps={deps(more)} />
    </MemoryRouter>,
  );
  return { user, ...view };
};

/** Open the page and join with the first camera and microphone. */
const enter = async (more: Partial<LiveDeps> = {}) => {
  const opened = open(more);
  await opened.user.click(await screen.findByRole("button", { name: "Join" }));
  await screen.findByRole("button", { name: "Leave" });
  return opened;
};

const alertText = async () => (await screen.findByRole("alert")).textContent;

beforeEach(() => {
  vi.resetAllMocks();
  room = new FakeRoom({ identity: "u-kim", name: "Kim" });
  media = new FakeMedia();
  opened = [];
  clock = Date.parse("2026-12-01T20:11:05.000Z");
  api.account.me.mockResolvedValue(kim);
  api.live.status.mockResolvedValue({ available: true });
  api.live.join.mockResolvedValue(joined);
  api.sessions.get.mockRejectedValue(new NotFound({}));
});
afterEach(cleanup);

describe("before joining", () => {
  it("says the room is off when the media server is, offers no join, and asks again on retry", async () => {
    api.live.status.mockResolvedValue({ available: false });
    const { user } = open();

    expect(await screen.findByText("The live room is off. An admin needs to start the media server.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
    // Nobody is asked for their camera for a room that cannot be joined.
    expect(media.listed).toBe(0);
    expect(api.live.status).toHaveBeenCalledTimes(1);

    api.live.status.mockResolvedValue({ available: true });
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(api.live.status).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole("button", { name: "Join" })).toBeTruthy();
    expect(screen.queryByText(/The live room is off/)).toBeNull();
  });

  it("says so when the status cannot be read", async () => {
    api.live.status.mockRejectedValue(new TypeError("Failed to fetch"));
    open();
    expect(await alertText()).toMatch(/Could not check the live room.*could not be reached/);
    expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
  });

  it("offers the cameras and microphones, shows the chosen camera, and frees it when another is chosen", async () => {
    const { user } = open();
    const camera = await screen.findByRole("combobox", { name: "Camera" });
    expect(within(camera).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "No camera",
      "Webcam",
      "Capture card",
    ]);
    expect(within(screen.getByRole("combobox", { name: "Microphone" })).getAllByRole("option")).toHaveLength(2);
    await waitFor(() => expect(media.previews).toEqual(["cam-1"]));

    await user.selectOptions(camera, "Capture card");
    await waitFor(() => expect(media.previews).toEqual(["cam-1", "cam-2"]));
    expect(media.stopped).toBe(1);
  });

  it("explains a blocked camera and a missing microphone, and still lets you join", async () => {
    media.devices = { cameras: [], microphones: [], cameraError: new DOMException("no", "NotAllowedError") };
    const { user } = open();
    const text = await alertText();
    expect(text).toMatch(/The browser blocked the camera/);
    expect(text).toMatch(/No microphone was found/);

    await user.click(screen.getByRole("button", { name: "Join" }));
    await screen.findByRole("button", { name: "Leave" });
    expect(room.callsOf("setCamera")).toEqual([]);
    expect(room.callsOf("setMicrophone")).toEqual([]);
  });
});

describe("joining", () => {
  it("asks the server, connects with what it returns, and publishes the camera fixed-size in H.264", async () => {
    await enter();

    expect(api.live.join).toHaveBeenCalledTimes(1);
    expect(room.callsOf("connect")).toEqual([{ method: "connect", url: joined.url, token: joined.token }]);
    const [camera] = room.callsOf("setCamera");
    expect(camera).toMatchObject({
      on: true,
      deviceId: "cam-1",
      settings: {
        videoCodec: "h264",
        simulcast: false,
        backupCodec: false,
        degradationPreference: "maintain-resolution",
      },
    });
    expect(room.callsOf("setMicrophone")).toEqual([{ method: "setMicrophone", on: true, deviceId: "mic-1" }]);
    // The preview's camera is let go once in the room.
    await waitFor(() => expect(media.stopped).toBe(1));
  });

  it("makes the room from the server's answer, whichever backend it names", async () => {
    const createRoom = vi.fn((_join: LiveJoin) => room);
    await enter({ createRoom });
    // An answer with no `backend` is LiveKit's, as before there was a choice.
    expect(createRoom.mock.calls).toEqual([[joined]]);
    cleanup();

    const relayJoin = {
      backend: "relay" as const,
      version: RELAY_PROTOCOL_VERSION,
      url: "wss://relay.example/v1/signal",
      token: "page-token",
      room: session.id,
      expiresInSeconds: 120,
    };
    api.live.join.mockResolvedValue(relayJoin);
    room = new FakeRoom({ identity: "u-kim", name: "Kim" });
    // The real page loads the backend's code here, so the room may come later.
    await enter({ createRoom: async (join) => (createRoom(join), room) });
    expect(createRoom.mock.calls.at(-1)).toEqual([relayJoin]);
    expect(room.callsOf("connect")).toEqual([{ method: "connect", url: relayJoin.url, token: "page-token" }]);
    expect(room.callsOf("setCamera")).toHaveLength(1);
  });

  it("asks for a reload when the server speaks a newer relay protocol than this page", async () => {
    api.live.join.mockResolvedValue({ ...joined, backend: "relay", version: RELAY_PROTOCOL_VERSION + 1, expiresInSeconds: 120 });
    const loaded: string[] = [];
    const backends = {
      livekit: async () => (loaded.push("livekit"), room),
      relay: async () => (loaded.push("relay"), room),
    };
    const { user } = open({ createRoom: (join) => roomFor(join, backends) });
    await user.click(await screen.findByRole("button", { name: "Join" }));
    expect(await alertText()).toMatch(/updated since this page was loaded. Reload the page/);
    expect(loaded).toEqual([]);
    expect(room.callsOf("connect")).toEqual([]);
    // Still in the lobby, able to try again.
    expect(screen.getByRole("button", { name: "Join" })).toBeTruthy();
  });

  it("says so when the room's code cannot be loaded", async () => {
    const { user } = open({ createRoom: () => Promise.reject(new TypeError("Failed to fetch dynamically imported module")) });
    await user.click(await screen.findByRole("button", { name: "Join" }));
    expect(await alertText()).toMatch(/could not be reached/);
    expect(screen.getByRole("button", { name: "Join" })).toBeTruthy();
  });

  it("joins without a camera when none is chosen", async () => {
    const { user } = open();
    await user.selectOptions(await screen.findByRole("combobox", { name: "Camera" }), "No camera");
    await user.click(screen.getByRole("button", { name: "Join" }));
    await screen.findByRole("button", { name: "Leave" });
    expect(room.callsOf("setCamera")).toEqual([]);
    expect(room.callsOf("setMicrophone")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Turn camera on" })).toBeTruthy();
  });

  it("disconnects when the page is left", async () => {
    const { unmount } = await enter();
    expect(room.callsOf("disconnect")).toEqual([]);
    unmount();
    expect(room.callsOf("disconnect")).toHaveLength(1);
  });

  it("behaves the same under StrictMode, which the app runs in and which runs every effect twice", async () => {
    const user = userEvent.setup();
    render(
      <StrictMode>
        <MemoryRouter>
          <LiveView deps={deps()} />
        </MemoryRouter>
      </StrictMode>,
    );
    await user.click(await screen.findByRole("button", { name: "Join" }));
    await screen.findByRole("button", { name: "Leave" });
    room.join("u-sam", "Sam");
    room.publish("u-sam", { source: "camera" });

    await waitFor(() => expect(room.callsOf("setSubscribed")).toHaveLength(1));
    expect(room.callsOf("connect")).toHaveLength(1);
    expect(room.callsOf("setCamera")).toHaveLength(1);
    // The doubled mount effect must not have left the room.
    expect(room.callsOf("disconnect")).toEqual([]);
    // Every preview opened along the way was closed again.
    await waitFor(() => expect(media.stopped).toBe(media.previews.length));
  });

  it("shows the room as off when the media server went away before joining", async () => {
    api.live.join.mockRejectedValue(new ServiceUnavailable({}));
    const { user } = open();
    await user.click(await screen.findByRole("button", { name: "Join" }));
    expect(await screen.findByText(/The live room is off/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
    expect(room.callsOf("connect")).toEqual([]);
  });

  it("says the room is unreachable when connecting fails, and lets you try again", async () => {
    room.failNext.connect = new Error("websocket closed");
    const { user } = open();
    await user.click(await screen.findByRole("button", { name: "Join" }));
    expect(await alertText()).toMatch(/The live room could not be reached/);

    await user.click(screen.getByRole("button", { name: "Join" }));
    await screen.findByRole("button", { name: "Leave" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("still joins when the camera will not start, and says why", async () => {
    room.failNext.setCamera = new DOMException("in use", "NotReadableError");
    await enter();
    expect(await alertText()).toMatch(/The camera could not be opened. Another program may be using it/);
    expect(screen.getByRole("button", { name: "Mute" })).toBeTruthy();
  });
});

describe("in the room", () => {
  it("shows everyone by name, with a volume control for the others", async () => {
    await enter();
    room.join("u-sam", "Sam");
    room.publish("u-sam", { source: "camera" });
    room.publish("u-sam", { source: "microphone", muted: true });

    const people = within(await screen.findByRole("list", { name: "People in the room" }));
    expect(people.getByText("Kim (you)")).toBeTruthy();
    const samTile = (await people.findByText("Sam")).closest("li")!;
    expect(within(samTile).getByText(/muted/)).toBeTruthy();
    // Sam's camera is asked for and then shown.
    await waitFor(() => expect(samTile.querySelector("video")?.getAttribute("aria-label")).toBe("Sam's camera"));
    expect(people.queryByRole("slider", { name: "Volume for Kim" })).toBeNull();

    fireEvent.change(people.getByRole("slider", { name: "Volume for Sam" }), { target: { value: "40" } });
    expect(room.callsOf("setVolume")).toEqual([
      { method: "setVolume", identity: "u-sam", what: "voice", volume: 0.4 },
    ]);
  });

  it("mutes and unmutes, and turns the camera off and on, keeping the fixed-size settings", async () => {
    const { user } = await enter();
    await user.click(screen.getByRole("button", { name: "Mute" }));
    expect(room.callsOf("setMicrophone").at(-1)).toMatchObject({ on: false });
    await user.click(await screen.findByRole("button", { name: "Unmute" }));
    expect(room.callsOf("setMicrophone").at(-1)).toMatchObject({ on: true, deviceId: "mic-1" });

    await user.click(screen.getByRole("button", { name: "Turn camera off" }));
    expect(room.callsOf("setCamera").at(-1)).toMatchObject({ on: false });
    await user.click(await screen.findByRole("button", { name: "Turn camera on" }));
    expect(room.callsOf("setCamera").at(-1)).toMatchObject({
      on: true,
      deviceId: "cam-1",
      settings: { videoCodec: "h264", simulcast: false, degradationPreference: "maintain-resolution" },
    });
  });

  it("switches to another camera from the device picker", async () => {
    const { user } = await enter();
    const section = within(screen.getByRole("region", { name: "Your microphone and camera" }));
    await user.selectOptions(section.getByRole("combobox", { name: "Camera" }), "Capture card");
    expect(room.callsOf("setCamera").at(-1)).toMatchObject({ on: true, deviceId: "cam-2" });
  });

  it("explains a blocked microphone", async () => {
    const { user } = await enter();
    await user.click(screen.getByRole("button", { name: "Mute" }));
    room.failNext.setMicrophone = new DOMException("denied", "NotAllowedError");
    await user.click(await screen.findByRole("button", { name: "Unmute" }));
    expect(await alertText()).toMatch(/The browser blocked the microphone/);
  });

  it("shows that it is reconnecting while the connection is down", async () => {
    await enter();
    room.setReconnecting(true);
    expect((await screen.findByText(/Reconnecting/)).getAttribute("role")).toBe("status");
    room.setReconnecting(false);
    await waitFor(() => expect(screen.queryByText(/Reconnecting/)).toBeNull());
  });

  it("goes back to the join step, saying why, when the connection is lost for good", async () => {
    await enter();
    room.end("lost");
    expect(await alertText()).toMatch(/connection to the live room was lost/);
    expect(await screen.findByRole("button", { name: "Join" })).toBeTruthy();
  });

  it("leaves on Leave", async () => {
    const { user } = await enter();
    await user.click(screen.getByRole("button", { name: "Leave" }));
    expect(room.callsOf("disconnect")).toHaveLength(1);
    expect(await screen.findByRole("button", { name: "Join" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers to turn sound on when the browser holds it back", async () => {
    const { user } = await enter();
    room.blockAudio();
    await user.click(await screen.findByRole("button", { name: "Turn on sound" }));
    expect(room.callsOf("startAudio")).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Turn on sound" })).toBeNull());
  });
});

describe("game feeds", () => {
  it("publishes a capture card as a camera track named as a game feed, with the typed label", async () => {
    const { user } = await enter();
    await user.click(screen.getByRole("button", { name: "Add a capture card" }));
    // The webcam in use is not the input offered first.
    expect((screen.getByRole("combobox", { name: "Video input" }) as HTMLSelectElement).value).toBe("cam-2");
    const label = screen.getByRole("textbox", { name: "Label" }) as HTMLInputElement;
    expect(label.value).toBe("Game");
    await user.clear(label);
    await user.type(label, "Switch");
    await user.click(screen.getByRole("button", { name: "Add this feed" }));

    expect(room.callsOf("publishCaptureCard")).toHaveLength(1);
    expect(room.callsOf("publishCaptureCard")[0]).toMatchObject({
      deviceId: "cam-2",
      settings: {
        name: gameTrackName("Switch"),
        videoCodec: "h264",
        simulcast: false,
        degradationPreference: "maintain-resolution",
        capture: { width: 1920, height: 1080 },
      },
    });
    // It is listed as ours and can be stopped; it did not replace the webcam.
    const mine = within(await screen.findByRole("list", { name: "Feeds you are sharing" }));
    expect(mine.getByText("Switch (yours)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Turn camera off" })).toBeTruthy();

    await user.click(mine.getByRole("button", { name: /Stop/ }));
    expect(room.callsOf("stopFeed")).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole("list", { name: "Feeds you are sharing" })).toBeNull());
  });

  it("publishes a screen share as a screen share, and warns about echo next to the button", async () => {
    const { user } = await enter();
    const share = screen.getByRole("button", { name: "Share a screen or window" });
    const note = document.getElementById(share.getAttribute("aria-describedby")!);
    expect(note?.textContent).toMatch(/everyone's voices.*echo/);

    await user.click(share);
    expect(room.callsOf("shareScreen")).toHaveLength(1);
    expect(room.callsOf("shareScreen")[0]!.settings).toMatchObject({
      videoCodec: "h264",
      simulcast: false,
      degradationPreference: "maintain-resolution",
    });
    expect(room.callsOf("publishCaptureCard")).toEqual([]);
    expect(room.state().people[0]!.tracks.map((track) => track.source)).toEqual(
      expect.arrayContaining(["screen_share", "screen_share_audio"]),
    );
    const mine = within(await screen.findByRole("list", { name: "Feeds you are sharing" }));
    expect(mine.getByText("Your screen")).toBeTruthy();
    // One screen at a time: its sound is told apart by there being only one.
    expect((share as HTMLButtonElement).disabled).toBe(true);
  });

  it("says so when the screen picker is closed without sharing", async () => {
    const { user } = await enter();
    room.failNext.shareScreen = new DOMException("Permission denied", "NotAllowedError");
    await user.click(screen.getByRole("button", { name: "Share a screen or window" }));
    expect(await alertText()).toBe("Screen sharing was cancelled or blocked.");
  });

  it("receives cameras and microphones only, until a game feed is picked; picking another drops the first", async () => {
    const { user } = await enter();
    room.join("u-sam", "Sam");
    const camera = room.publish("u-sam", { source: "camera" });
    const microphone = room.publish("u-sam", { source: "microphone" });
    const card = room.publish("u-sam", { source: "camera", name: gameTrackName("Switch") });
    const shared = room.publish("u-sam", { source: "screen_share" });
    const sharedAudio = room.publish("u-sam", { source: "screen_share_audio" });

    const picker = await screen.findByRole("combobox", { name: "Watch" });
    await waitFor(() => expect(room.callsOf("setSubscribed")).toHaveLength(2));
    expect(room.callsOf("setSubscribed").map((call) => [call.trackSid, call.subscribed])).toEqual([
      [camera, true],
      [microphone, true],
    ]);
    expect(screen.getByText("Pick a game feed below to watch it.")).toBeTruthy();

    await user.selectOptions(picker, "Switch (Sam)");
    await waitFor(() => expect(room.callsOf("setSubscribed")).toHaveLength(3));
    expect(room.callsOf("setSubscribed")[2]).toMatchObject({ trackSid: card, subscribed: true });
    const game = within(screen.getByRole("region", { name: "Game" }));
    await waitFor(() => expect(room.callsOf("attach").some((call) => call.trackSid === card)).toBe(true));
    expect(game.queryByRole("slider", { name: "Game volume" })).toBeNull();

    await user.selectOptions(picker, "Sam's screen");
    await waitFor(() => expect(room.callsOf("setSubscribed")).toHaveLength(6));
    expect(room.callsOf("setSubscribed").slice(3).map((call) => [call.trackSid, call.subscribed])).toEqual([
      [card, false],
      [shared, true],
      [sharedAudio, true],
    ]);
    // A screen share with sound gets its own volume.
    fireEvent.change(game.getByRole("slider", { name: "Game volume" }), { target: { value: "25" } });
    expect(room.callsOf("setVolume").at(-1)).toEqual({
      method: "setVolume",
      identity: "u-sam",
      what: "game",
      volume: 0.25,
    });

    await user.selectOptions(picker, "Nothing");
    await waitFor(() => expect(room.callsOf("setSubscribed")).toHaveLength(8));
    expect(room.callsOf("setSubscribed").slice(6).every((call) => !call.subscribed)).toBe(true);
  });

  it("stops watching a feed that goes away", async () => {
    const { user } = await enter();
    room.join("u-sam", "Sam");
    const card = room.publish("u-sam", { source: "camera", name: gameTrackName("Switch") });
    await user.selectOptions(await screen.findByRole("combobox", { name: "Watch" }), "Switch (Sam)");
    room.unpublish(card);
    expect(await screen.findByText("No game feeds yet.")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "Watch" })).toBeNull();
  });
});

describe("Go live with OBS", () => {
  const link = "smashclips://feed?site=https%3A%2F%2Fclips.example.com&code=abc.def";
  /** A feed from OBS as LiveKit puts it in the room: a participant of its own, named after its owner. */
  const obsJoins = (ownerId: string, ownerName: string, label: string) => {
    const identity = feedIdentity(ownerId, obsFeedKey(label, "a1b2c3"));
    room.join(identity, ownerName);
    const audio = room.publish(identity, { source: "microphone", name: "synthesized-microphone" });
    const video = room.publish(identity, { source: "camera", name: "synthesized-camera" });
    return { identity, video, audio };
  };

  it("asks the server for a link with the typed label, opens it, and says what happens next", async () => {
    api.live.obsFeed.mockResolvedValue({ link, expiresInSeconds: 300 });
    const { user } = await enter();
    const button = screen.getByRole("button", { name: "Go live with OBS" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await user.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");

    const label = screen.getByRole("textbox", { name: "Label" }) as HTMLInputElement;
    expect(label.value).toBe("Game");
    await user.clear(label);
    await user.type(label, "  Factorio ");
    await user.click(screen.getByRole("button", { name: "Open OBS" }));

    await waitFor(() => expect(opened).toEqual([link]));
    expect(api.live.obsFeed).toHaveBeenCalledWith({ payload: { label: "Factorio" } });
    const note = await screen.findByText(/Opening the companion app.*“Factorio” appears/);
    expect(note.closest("[role=status]")).toBeTruthy();
    // If nothing opened, the same link can be tried by hand, and the page says what is missing.
    const again = screen.getByRole("link", { name: "Open the companion again" });
    expect(again.getAttribute("href")).toBe(link);
    // In the hidden frame, never the page's own window: leaving the page would leave the room.
    expect(again.getAttribute("target")).toBe(document.querySelector("iframe")?.getAttribute("name"));
    expect(screen.getByText(/companion app is not installed.*5 minutes/)).toBeTruthy();
    // Nothing was published from the browser.
    expect(room.callsOf("publishCaptureCard")).toEqual([]);
    expect(room.callsOf("shareScreen")).toEqual([]);
  });

  it("says so when the media server is off, and opens nothing", async () => {
    api.live.obsFeed.mockRejectedValue(new ServiceUnavailable({}));
    const { user } = await enter();
    await user.click(screen.getByRole("button", { name: "Go live with OBS" }));
    await user.click(screen.getByRole("button", { name: "Open OBS" }));
    expect(await alertText()).toMatch(/The feed could not be set up\. The live room is off/);
    expect(opened).toEqual([]);
    expect(screen.queryByRole("link", { name: "Open the companion again" })).toBeNull();
  });

  it("shows someone else's feed from OBS as a game feed of theirs, not as a person", async () => {
    const { user } = await enter();
    room.join("u-sam", "Sam");
    const feed = obsJoins("u-sam", "Sam", "Factorio");

    const picker = await screen.findByRole("combobox", { name: "Watch" });
    expect(within(picker).getByRole("option", { name: "Factorio (Sam)" })).toBeTruthy();
    // One tile for Sam, none for the feed; and nothing of the feed is received yet.
    const people = within(screen.getByRole("list", { name: "People in the room" }));
    expect(people.getAllByRole("listitem")).toHaveLength(2);
    expect(people.getAllByText("Sam")).toHaveLength(1);
    expect(room.callsOf("setSubscribed")).toEqual([]);

    await user.selectOptions(picker, "Factorio (Sam)");
    await waitFor(() => expect(room.callsOf("setSubscribed")).toHaveLength(2));
    expect(new Set(room.callsOf("setSubscribed").map((call) => call.trackSid))).toEqual(new Set([feed.video, feed.audio]));
    await waitFor(() => expect(room.callsOf("attach").some((call) => call.trackSid === feed.video)).toBe(true));
    // The game's sound has its own volume, set on the feed's participant.
    const game = within(screen.getByRole("region", { name: "Game" }));
    fireEvent.change(game.getByRole("slider", { name: "Game volume" }), { target: { value: "30" } });
    expect(room.callsOf("setVolume").at(-1)).toEqual({
      method: "setVolume",
      identity: feed.identity,
      what: "game",
      volume: 0.3,
    });
    // It is not ours to stop.
    expect(screen.queryByRole("list", { name: "Feeds you are sharing" })).toBeNull();
  });

  it("lists our own feed from OBS as ours, to be stopped in the companion, and plays its picture without its sound", async () => {
    const { user } = await enter();
    const feed = obsJoins("u-kim", "Kim", "Factorio");

    const mine = within(await screen.findByRole("list", { name: "Feeds you are sharing" }));
    expect(mine.getByText("Factorio (yours)")).toBeTruthy();
    expect(mine.getByText(/from OBS.*companion app/)).toBeTruthy();
    expect(mine.queryByRole("button", { name: /Stop/ })).toBeNull();
    // Still just us in the room.
    expect(within(screen.getByRole("list", { name: "People in the room" })).getAllByRole("listitem")).toHaveLength(1);

    await user.selectOptions(screen.getByRole("combobox", { name: "Watch" }), "Factorio (yours)");
    await waitFor(() => expect(room.callsOf("setSubscribed")).toHaveLength(1));
    expect(room.callsOf("setSubscribed")[0]).toMatchObject({ trackSid: feed.video, subscribed: true });
    expect(screen.queryByRole("slider", { name: "Game volume" })).toBeNull();
  });
});

describe("Clip that!", () => {
  const marker = { markerId: "5f0c1c5e-0000-4000-8000-0000000000bb", at: 1234, label: "", source: "user" };

  it("saves a marker and confirms it with the marker's time", async () => {
    api.live.clipThat.mockResolvedValue(marker);
    const { user } = await enter();
    await user.click(screen.getByRole("button", { name: "Clip that!" }));
    expect(api.live.clipThat).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Marker saved at 20:34.")).toBeTruthy();
  });

  it("works from the keyboard, but not while typing in a field", async () => {
    api.live.clipThat.mockResolvedValue(marker);
    const { user } = await enter();
    await user.keyboard("c");
    expect(api.live.clipThat).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Marker saved at 20:34.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Add a capture card" }));
    await user.type(screen.getByRole("textbox", { name: "Label" }), "cc");
    await user.keyboard("{Control>}c{/Control}");
    expect(api.live.clipThat).toHaveBeenCalledTimes(1);

    // Back on a button, it works again.
    screen.getByRole("button", { name: "Leave" }).focus();
    await user.keyboard("c");
    expect(api.live.clipThat).toHaveBeenCalledTimes(2);
  });

  it("says so when the marker could not be saved", async () => {
    api.live.clipThat.mockRejectedValue(new NotFound({}));
    const { user } = await enter();
    await user.click(screen.getByRole("button", { name: "Clip that!" }));
    expect(await alertText()).toMatch(/The marker was not saved. Nothing is being recorded yet/);
    expect(screen.queryByText(/Marker saved/)).toBeNull();
  });
});

describe("matches", () => {
  it("starts a match, shows it running with its time, and ends it", async () => {
    api.live.status.mockResolvedValue({ available: true, session });
    api.live.startMatch.mockResolvedValue(match);
    api.live.endMatch.mockResolvedValue({ ...match, endedAt: 700 });
    const { user } = await enter();
    const controls = within(screen.getByRole("region", { name: "Live controls" }));
    expect(controls.getByText("No match in progress")).toBeTruthy();
    expect(controls.queryByRole("button", { name: "End match" })).toBeNull();

    await user.click(controls.getByRole("button", { name: "New match" }));
    expect(api.live.startMatch).toHaveBeenCalledTimes(1);
    expect(await controls.findByText(/Match in progress/)).toBeTruthy();
    // The session began at 20:00:00, the match 600 s in, and it is now 20:11:05.
    expect(controls.getByRole("timer").textContent).toBe("1:05");

    await user.click(controls.getByRole("button", { name: "End match" }));
    expect(api.live.endMatch).toHaveBeenCalledWith({ params: { matchId: match.id } });
    expect(await controls.findByText("No match in progress")).toBeTruthy();
    expect(controls.queryByRole("button", { name: "End match" })).toBeNull();
  });

  it("shows a match someone else started", async () => {
    api.live.status.mockResolvedValue({ available: true, session });
    api.sessions.get.mockResolvedValue({ matches: [{ ...match, id: "old", endedAt: 300 }, match] });
    await enter();
    const controls = within(screen.getByRole("region", { name: "Live controls" }));
    expect(await controls.findByText(/Match in progress/)).toBeTruthy();
    expect(api.sessions.get).toHaveBeenCalledWith({ params: { sessionId: session.id } });
    expect(controls.getByRole("timer").textContent).toBe("1:05");
  });

  it("lists the night's ended matches and plays one that has been cut, keeping its link while it plays", async () => {
    api.live.status.mockResolvedValue({ available: true, session });
    const cut = (url: string) => ({ ...match, id: "old", startedAt: 60, endedAt: 300, cut: { url, from: 60, to: 300 } });
    api.sessions.get.mockResolvedValue({ matches: [cut("https://bucket.example/first.mp4?signed"), match] });
    const { user } = await enter({ pollMs: 50 });
    const list = within(await screen.findByRole("region", { name: "Tonight's matches" }));
    expect(list.getByText(/Match 1 · 1:00 · 4:00/)).toBeTruthy();
    // The match still being played is not in it.
    expect(list.queryByText(/Match 2/)).toBeNull();
    await user.click(list.getByRole("button", { name: "Play Match 1" }));
    const video = screen.getByLabelText("Match 1, cut during the night");
    expect(video.getAttribute("src")).toBe("https://bucket.example/first.mp4?signed");
    // The page reads the session again, with a fresh link: the video playing keeps the one it started with.
    const reads = api.sessions.get.mock.calls.length;
    api.sessions.get.mockResolvedValue({ matches: [cut("https://bucket.example/fresh.mp4?signed"), match] });
    await waitFor(() => expect(api.sessions.get.mock.calls.length).toBeGreaterThan(reads + 1));
    expect(screen.getByLabelText("Match 1, cut during the night").getAttribute("src")).toBe("https://bucket.example/first.mp4?signed");
  });

  it("says so when a match could not be started", async () => {
    api.live.startMatch.mockRejectedValue(new TypeError("Failed to fetch"));
    const { user } = await enter();
    await user.click(screen.getByRole("button", { name: "New match" }));
    expect(await alertText()).toMatch(/The match was not started.*could not be reached/);
    expect(screen.getByText("No match in progress")).toBeTruthy();
  });
});

describe("Stop for the night", () => {
  it("is not offered to members", async () => {
    await enter();
    await waitFor(() => expect(api.account.me).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Stop for the night" })).toBeNull();
  });

  it("asks an admin first, then ends the night and says the session is being put together", async () => {
    api.account.me.mockResolvedValue(sam);
    api.liveAdmin.end.mockResolvedValue(undefined);
    const { user } = await enter();

    await user.click(await screen.findByRole("button", { name: "Stop for the night" }));
    const dialog = within(screen.getByRole("alertdialog", { name: "Stop for the night?" }));
    expect(api.liveAdmin.end).not.toHaveBeenCalled();

    // Backing out changes nothing.
    await user.click(dialog.getByRole("button", { name: "Keep going" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(api.liveAdmin.end).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Leave" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Stop for the night" }));
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Stop for the night" }));
    expect(api.liveAdmin.end).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/The session is being put together/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to the sessions list" }).getAttribute("href")).toBe("/");
    expect(room.callsOf("disconnect")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Clip that!" })).toBeNull();
  });

  it("stays in the room and says why when the night could not be stopped", async () => {
    api.account.me.mockResolvedValue(sam);
    api.liveAdmin.end.mockRejectedValue(new NotFound({}));
    const { user } = await enter();
    await user.click(await screen.findByRole("button", { name: "Stop for the night" }));
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Stop for the night" }));
    expect(await alertText()).toMatch(/The night was not stopped/);
    expect(screen.getByRole("button", { name: "Leave" })).toBeTruthy();
    expect(room.callsOf("disconnect")).toEqual([]);
  });

  it("shows the same thing to everyone else when the room closes", async () => {
    await enter();
    room.end("closed");
    expect(await screen.findByText(/The session is being put together/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to the sessions list" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Join" })).toBeNull();
  });
});

describe("the recording indicator", () => {
  it("follows the status as it is polled", async () => {
    await enter({ pollMs: 20 });
    expect(screen.getByText("Not recording")).toBeTruthy();

    api.live.status.mockResolvedValue({ available: true, session });
    expect((await screen.findByText("Recording")).getAttribute("role")).toBe("status");

    api.live.status.mockResolvedValue({ available: true });
    expect(await screen.findByText("Not recording")).toBeTruthy();
  });
});
