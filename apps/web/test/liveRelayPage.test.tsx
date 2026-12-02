// @vitest-environment jsdom
/**
 * The live page on the relay backend: the real page (`LiveView`), the real
 * relay room, a relay that speaks the contract (`support/fakeRelay.ts`) and
 * a browser with no media (`support/fakeBrowser.ts`). The same things a
 * person sees in `livePage.test.tsx`, where the room is a fake.
 */
import { RELAY_PROTOCOL_VERSION } from "@smash-clips/core";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NotFound } from "effect/http-api/HttpApiError";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { roomFor } from "../src/features/live/backend.ts";
import { LiveView } from "../src/features/live/LiveView.tsx";
import { createRelayRoom } from "../src/features/live/relay/relayRoom.ts";
import type { LiveRoom } from "../src/features/live/room.ts";
import { FakeMedia } from "../src/features/live/testing/fakeRoom.ts";
import { type FakeBrowser, fakeBrowser, openNodeSocket } from "./support/fakeBrowser.ts";
import { FakeRelay } from "./support/fakeRelay.ts";

const api = vi.hoisted(() => ({
  account: { me: vi.fn() },
  live: { status: vi.fn(), join: vi.fn(), clipThat: vi.fn(), startMatch: vi.fn(), endMatch: vi.fn(), obsFeed: vi.fn() },
  liveAdmin: { end: vi.fn() },
  sessions: { get: vi.fn() },
}));
vi.mock("../src/api.ts", () => ({ run: (call: (client: typeof api) => unknown) => call(api) }));

const kim = { userId: "u-kim", name: "Kim" };
const sam = { userId: "u-sam", name: "Sam" };

let relay: FakeRelay;
let browser: FakeBrowser;
let rooms: LiveRoom[];
/** Which backend's code the page asked for. */
let loaded: string[];

/** Open the page and join, as Kim, with the first camera and microphone. */
const enter = async () => {
  const user = userEvent.setup();
  render(
    <MemoryRouter>
      <LiveView
        deps={{
          media: new FakeMedia(),
          createRoom: (join) =>
            roomFor(join, {
              livekit: async () => {
                loaded.push("livekit");
                throw new Error("the relay runs this room");
              },
              relay: async () => {
                loaded.push("relay");
                const room = createRelayRoom(browser.deps, { signal: { retryFirstMs: 10, leaveMs: 200 } });
                rooms.push(room);
                return room;
              },
            }),
          pollMs: 60_000,
          now: () => Date.now(),
          openLink: () => {},
        }}
      />
    </MemoryRouter>,
  );
  await user.click(await screen.findByRole("button", { name: "Join" }));
  await screen.findByRole("button", { name: "Leave" }, { timeout: 3000 });
  return user;
};

const people = () =>
  within(screen.getByRole("list", { name: "People in the room" }))
    .getAllByRole("listitem")
    .map((item) => item.querySelector(".live-tile-name")?.textContent);

beforeEach(async () => {
  vi.resetAllMocks();
  relay = await FakeRelay.start();
  browser = fakeBrowser(openNodeSocket);
  rooms = [];
  loaded = [];
  api.account.me.mockResolvedValue({ id: kim.userId, name: kim.name, email: "kim@example.com", role: "member" });
  api.live.status.mockResolvedValue({ available: true });
  api.sessions.get.mockRejectedValue(new NotFound({}));
  // What the API answers when the relay runs the room.
  api.live.join.mockImplementation(async () => ({
    backend: "relay",
    version: RELAY_PROTOCOL_VERSION,
    url: relay.url,
    token: await relay.token(kim),
    room: relay.room,
    expiresInSeconds: 120,
  }));
});
afterEach(async () => {
  cleanup();
  for (const room of rooms) await room.disconnect().catch(() => {});
  await relay.stop();
});

describe("the live page on the relay", () => {
  it("loads the relay's room and not LiveKit's, joins, and publishes the microphone and camera", async () => {
    await enter();
    expect(loaded).toEqual(["relay"]);
    expect(people()).toEqual(["Kim (you)"]);
    expect(relay.tracksOf(kim.userId).map((track) => track.source)).toEqual(["mic", "camera"]);
    expect(screen.getByRole("button", { name: "Mute" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Turn camera off" })).toBeTruthy();
    // Our own camera is on the page, from the device.
    await waitFor(() => expect([...browser.playback.shown.values()].map((track) => track.from)).toEqual(["camera:cam-1"]));
  });

  it("mutes, and turns the camera off, with the same buttons", async () => {
    const user = await enter();
    await user.click(screen.getByRole("button", { name: "Mute" }));
    await screen.findByRole("button", { name: "Unmute" });
    await user.click(screen.getByRole("button", { name: "Turn camera off" }));
    await screen.findByRole("button", { name: "Turn camera on" });
    expect(relay.tracksOf(kim.userId).map((track) => [track.source, track.paused])).toEqual([
      ["mic", true],
      ["camera", true],
    ]);
    expect(people()).toEqual(["Kim (you) · muted"]);
  });

  it("receives another person's camera and voice by itself, and their game feed only when it is picked", async () => {
    const user = await enter();
    relay.enter(sam.userId, sam.name);
    const camera = relay.publish(sam.userId, { source: "camera" });
    const voice = relay.publish(sam.userId, { source: "mic" });
    const game = relay.publish(sam.userId, { source: "game", label: "Switch" });

    await waitFor(() => expect(people()).toEqual(["Kim (you)", "Sam"]));
    await waitFor(() =>
      expect(relay.consumersOf(kim.userId).map((consumer) => consumer.trackId).sort()).toEqual([camera.id, voice.id].sort()),
    );
    await screen.findByLabelText("Sam's camera");

    const picker = await screen.findByRole("combobox", { name: "Watch" });
    expect(within(picker).getAllByRole("option").map((option) => option.textContent)).toEqual(["Nothing", "Switch (Sam)"]);
    await user.selectOptions(picker, "Switch (Sam)");
    await screen.findByLabelText("Switch (Sam)");
    expect(relay.consumersOf(kim.userId).map((consumer) => consumer.trackId)).toContain(game.id);

    await user.selectOptions(picker, "Nothing");
    await waitFor(() => expect(relay.consumersOf(kim.userId)).toHaveLength(2));
  });

  it("adds a capture card under its label and stops it again", async () => {
    const user = await enter();
    await user.click(screen.getByRole("button", { name: "Add a capture card" }));
    await user.clear(screen.getByRole("textbox", { name: "Label" }));
    await user.type(screen.getByRole("textbox", { name: "Label" }), "Switch");
    await user.click(screen.getByRole("button", { name: "Add this feed" }));

    const mine = await screen.findByRole("list", { name: "Feeds you are sharing" });
    expect(within(mine).getByText("Switch (yours)")).toBeTruthy();
    expect(relay.tracksOf(kim.userId).at(-1)).toMatchObject({ source: "game", origin: "device", feed: "Switch" });

    await user.click(within(mine).getByRole("button", { name: /Stop/ }));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Feeds you are sharing" })).toBeNull());
    expect(relay.tracksOf(kim.userId).map((track) => track.source)).toEqual(["mic", "camera"]);
  });

  it("lists our own feed from OBS as ours, to be stopped in the companion, and not as a person", async () => {
    await enter();
    relay.obsFeed(kim.userId, kim.name, "Factorio");
    const mine = await screen.findByRole("list", { name: "Feeds you are sharing" });
    expect(within(mine).getByText("Factorio (yours)")).toBeTruthy();
    expect(within(mine).getByText(/from OBS/)).toBeTruthy();
    expect(within(mine).queryByRole("button")).toBeNull();
    expect(people()).toEqual(["Kim (you)"]);
  });

  it("shows the night as over when the room is closed for everyone", async () => {
    await enter();
    relay.closeRoom();
    expect(await screen.findByText(/being put together/)).toBeTruthy();
    expect(browser.capture.live()).toEqual([]);
  });

  it("goes back to the join step, saying why, when another tab takes its place", async () => {
    await enter();
    const other = createRelayRoom(fakeBrowser(openNodeSocket).deps);
    rooms.push(other);
    await other.connect(relay.url, await relay.token(kim));
    expect((await screen.findByRole("alert")).textContent).toMatch(/another tab or device/);
    expect(await screen.findByRole("button", { name: "Join" })).toBeTruthy();
  });

  it("says it is reconnecting while the socket is down, and carries on when it is back", async () => {
    await enter();
    relay.refuseSockets(true);
    relay.drop(kim.userId);
    expect((await screen.findByText(/Reconnecting/)).getAttribute("role")).toBe("status");
    relay.refuseSockets(false);
    await waitFor(() => expect(screen.queryByText(/Reconnecting/)).toBeNull(), { timeout: 3000 });
    expect(people()).toEqual(["Kim (you)"]);
    expect(relay.tracksOf(kim.userId)).toHaveLength(2);
  });

  it("leaves the relay when Leave is pressed", async () => {
    const user = await enter();
    await user.click(screen.getByRole("button", { name: "Leave" }));
    await screen.findByRole("button", { name: "Join" });
    expect(relay.has(kim.userId)).toBe(false);
    expect(browser.capture.live()).toEqual([]);
  });
});
