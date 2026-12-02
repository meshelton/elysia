import { RelayErrorCode, type RelayNotification, RelayRequest } from "@smash-clips/core";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EndReason } from "../src/features/live/room.ts";
import {
  type JoinAnswer,
  type OpenSocket,
  RelaySignal,
  type RoomNotification,
  SignalError,
  type SocketHandlers,
} from "../src/features/live/relay/signal.ts";

/** One socket the signalling opened, with the relay's end in the test's hands. */
class Wire {
  readonly sent: Array<{ type: string; id: number; method: string; data: Record<string, unknown> }> = [];
  closed = false;
  constructor(
    readonly url: string,
    private readonly handlers: SocketHandlers,
  ) {}
  /** The connection is made. */
  open() {
    this.handlers.open();
  }
  /** The relay sends something. */
  say(message: unknown) {
    this.handlers.message(typeof message === "string" ? message : JSON.stringify(message));
  }
  /** The connection dies. */
  drop() {
    this.handlers.close();
  }
  /** The last request of a method, which must have been sent. */
  last(method: string) {
    const request = this.sent.findLast((each) => each.method === method);
    if (!request) throw new Error(`no ${method} was sent`);
    return request;
  }
  answer(method: string, data: unknown = {}) {
    this.say({ type: "response", id: this.last(method).id, ok: true, data });
  }
  refuse(method: string, code: string) {
    this.say({ type: "response", id: this.last(method).id, ok: false, error: { code, message: `refused: ${code}` } });
  }
}

const trackId = "5f0c1c5e-0000-4000-8000-000000000001";
const kim = { id: "u-kim", userId: "u-kim", name: "Kim", kind: "person", tracks: [] };
const camera = { id: trackId, peerId: "u-sam", source: "camera", origin: "device", label: "Sam", paused: false };
const joinAnswer = (resume = "resume-1") => ({
  peerId: "u-kim",
  resume,
  routerRtpCapabilities: { codecs: [] },
  publish: ["camera", "mic"],
  watch: true,
  room: { peers: [kim], speaking: [] },
});

let wires: Wire[];
let notifications: RoomNotification[];
let resumed: JoinAnswer[];
let reconnecting: number;
let endings: EndReason[];
let signal: RelaySignal;

const openSocket: OpenSocket = (url, handlers) => {
  const wire = new Wire(url, handlers);
  wires.push(wire);
  return {
    send: (text) => {
      if (wire.closed) throw new Error("closed");
      wire.sent.push(JSON.parse(text));
    },
    close: () => {
      wire.closed = true;
    },
  };
};

const wire = (index = -1): Wire => {
  const found = wires.at(index);
  if (!found) throw new Error("no socket was opened");
  return found;
};

/** Open the socket and get into the room. */
const enter = async () => {
  const joining = signal.join("page-token");
  wire().open();
  wire().answer("join", joinAnswer());
  await joining;
};

/** Let the promises that an answer settled run their course. */
const settled = () => vi.advanceTimersByTimeAsync(0);

/** The error a promise rejects with. */
const failure = async (promise: Promise<unknown>): Promise<SignalError> => {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof SignalError)) throw new Error(`expected a SignalError, got ${String(error)}`);
  return error;
};

beforeEach(() => {
  vi.useFakeTimers();
  wires = [];
  notifications = [];
  resumed = [];
  reconnecting = 0;
  endings = [];
  signal = new RelaySignal({
    url: "wss://relay.example/v1/signal",
    openSocket,
    onNotification: (notification) => notifications.push(notification),
    onReconnecting: () => (reconnecting += 1),
    onResumed: (answer) => resumed.push(answer),
    onEnded: (reason) => endings.push(reason),
  });
});
afterEach(() => vi.useRealTimers());

describe("joining", () => {
  it("opens the socket at the address from the API and sends the token with the protocol's version first", async () => {
    const joining = signal.join("page-token");
    expect(wire().url).toBe("wss://relay.example/v1/signal");
    // Nothing is sent before the socket is open.
    expect(wire().sent).toEqual([]);
    wire().open();
    expect(wire().sent).toEqual([{ type: "request", id: 1, method: "join", data: { version: 1, token: "page-token" } }]);
    wire().answer("join", joinAnswer());
    const answer = await joining;
    expect(answer.peerId).toBe("u-kim");
    expect(answer.room.peers.map((peer) => peer.name)).toEqual(["Kim"]);
    expect(answer.publish).toEqual(["camera", "mic"]);
  });

  it("sends only messages the contract's own schema accepts", async () => {
    await enter();
    void signal.request("createTransport", { direction: "send" }).catch(() => {});
    void signal.request("setPreferredLayers", { consumerId: "c1", spatialLayer: 0 }).catch(() => {});
    void signal.request("ping", {}).catch(() => {});
    for (const sent of wire().sent) {
      expect(Schema.decodeUnknownOption(RelayRequest)(sent)._tag, JSON.stringify(sent)).toBe("Some");
    }
    // A different id for every request on the socket.
    expect(new Set(wire().sent.map((sent) => sent.id)).size).toBe(wire().sent.length);
  });

  it.each(RelayErrorCode.literals)("rejects with the relay's own code when it refuses with %s", async (code) => {
    const joining = signal.join("page-token");
    wire().open();
    wire().refuse("join", code);
    const error = await failure(joining);
    expect(error.code).toBe(code);
    expect(wire().closed).toBe(true);
    // Nobody was in the room, so nothing ended.
    expect(endings).toEqual([]);
  });

  it("rejects when the relay cannot be reached", async () => {
    const joining = signal.join("page-token");
    wire().drop();
    expect((await failure(joining)).code).toBe("dropped");
  });

  it("rejects when the socket never opens", async () => {
    const joining = signal.join("page-token");
    vi.advanceTimersByTime(10_000);
    expect((await failure(joining)).code).toBe("timeout");
    expect(wire().closed).toBe(true);
  });

  it("rejects when the socket opens and the relay never answers", async () => {
    const joining = signal.join("page-token");
    wire().open();
    vi.advanceTimersByTime(10_000);
    expect((await failure(joining)).code).toBe("timeout");
  });

  it("can be tried again after a failure, and not twice at once", async () => {
    const first = signal.join("page-token");
    expect((await failure(signal.join("page-token"))).code).toBe("not-joined");
    wire().drop();
    await failure(first);
    const second = signal.join("another-token");
    wire().open();
    wire().answer("join", joinAnswer());
    expect((await second).peerId).toBe("u-kim");
  });

  it("refuses requests before the room is joined", async () => {
    expect((await failure(signal.request("ping", {}))).code).toBe("closed");
  });

  it("drops notifications that arrive before the join is answered: the answer's snapshot has them", async () => {
    const joining = signal.join("page-token");
    wire().open();
    wire().say({ type: "notification", event: "speaking", data: { peerIds: ["u-sam"] } });
    wire().answer("join", joinAnswer());
    await joining;
    expect(notifications).toEqual([]);
  });
});

describe("requests and answers", () => {
  beforeEach(enter);

  it("matches answers to requests by id, in whatever order they come", async () => {
    const first = signal.request("createTransport", { direction: "send" });
    const second = signal.request("restartIce", { transportId: "t-9" });
    const [one, two] = wire().sent.slice(-2);
    wire().say({ type: "response", id: two!.id, ok: true, data: { iceParameters: { usernameFragment: "new" } } });
    wire().say({
      type: "response",
      id: one!.id,
      ok: true,
      data: { transportId: "t-1", iceParameters: {}, iceCandidates: [], dtlsParameters: {} },
    });
    expect((await second).iceParameters).toEqual({ usernameFragment: "new" });
    expect((await first).transportId).toBe("t-1");
  });

  it("passes mediasoup's own values through untouched", async () => {
    const asked = signal.request("consume", { transportId: "t-1", trackId: trackId as never, rtpCapabilities: {} });
    const rtpParameters = { codecs: [{ mimeType: "video/H264", parameters: { "profile-level-id": "42e01f" } }] };
    wire().answer("consume", { consumerId: "c-1", trackId, kind: "video", rtpParameters });
    expect((await asked).rtpParameters).toEqual(rtpParameters);
  });

  it("rejects with the relay's code and message", async () => {
    const asked = signal.request("pauseTrack", { trackId: trackId as never });
    wire().refuse("pauseTrack", "not-found");
    const error = await failure(asked);
    expect(error.code).toBe("not-found");
    expect(error.message).toBe("refused: not-found");
  });

  it("rejects an answer that is not what the method answers", async () => {
    const asked = signal.request("createTransport", { direction: "recv" });
    wire().answer("createTransport", { transport: "t-1" });
    expect((await failure(asked)).code).toBe("invalid");
  });

  it("ignores fields it does not know in an answer", async () => {
    const asked = signal.request("produce", {
      transportId: "t-1",
      kind: "video",
      rtpParameters: {},
      source: "camera",
      origin: "device",
    });
    wire().answer("produce", { track: { ...camera, peerId: "u-kim", sizes: 2 }, recorder: "running" });
    expect((await asked).track.source).toBe("camera");
  });

  it("gives up on a request that gets no answer, and ignores the answer if it comes late", async () => {
    const asked = signal.request("ping", {});
    const id = wire().last("ping").id;
    vi.advanceTimersByTime(10_000);
    expect((await failure(asked)).code).toBe("timeout");
    wire().say({ type: "response", id, ok: true, data: {} });
    expect(endings).toEqual([]);
  });
});

describe("notifications", () => {
  beforeEach(enter);

  const all: RelayNotification[] = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))([
    { type: "notification", event: "peerJoined", data: { peer: { ...kim, id: "u-sam", userId: "u-sam", name: "Sam" } } },
    { type: "notification", event: "trackStarted", data: { track: camera } },
    { type: "notification", event: "trackPaused", data: { trackId, paused: true } },
    { type: "notification", event: "speaking", data: { peerIds: ["u-sam"] } },
    { type: "notification", event: "trackEnded", data: { peerId: "u-sam", trackId } },
    { type: "notification", event: "peerLeft", data: { peerId: "u-sam" } },
  ]) as RelayNotification[];

  it("passes on every change to the room, in order", () => {
    for (const notification of all) wire().say(notification);
    expect(notifications).toEqual(all);
  });

  it.each(["closed", "removed", "elsewhere"] as const)(
    "ends the stay when the relay says `ended: %s`, and does not try to come back",
    async (reason) => {
      const waiting = signal.request("ping", {});
      wire().say({ type: "notification", event: "ended", data: { reason } });
      expect(endings).toEqual([reason]);
      expect(wire().closed).toBe(true);
      expect((await failure(waiting)).code).toBe("closed");
      // The relay closes the socket after `ended`. That is not a drop.
      wire().drop();
      vi.advanceTimersByTime(60_000);
      expect(wires).toHaveLength(1);
      expect(reconnecting).toBe(0);
      expect(endings).toEqual([reason]);
      expect((await failure(signal.request("ping", {}))).code).toBe("closed");
    },
  );

  it.each<[string, unknown]>([
    ["text that is not JSON", "{ not json"],
    ["JSON that is not a message", [1, 2, 3]],
    ["a type nobody knows", { type: "greeting", text: "hello" }],
    ["an event nobody knows", { type: "notification", event: "roomRenamed", data: { name: "Friday" } }],
    ["a known event with the wrong data", { type: "notification", event: "trackPaused", data: { paused: "yes" } }],
    ["an end for a reason nobody knows", { type: "notification", event: "ended", data: { reason: "bored" } }],
    ["an answer to nothing we asked", { type: "response", id: 4242, ok: true, data: {} }],
    ["an answer with no id", { type: "response", ok: true, data: {} }],
    ["a request, which only pages send", { type: "request", id: 1, method: "ping", data: {} }],
  ])("drops %s and carries on", (_name, message) => {
    wire().say(message);
    expect(notifications).toEqual([]);
    expect(endings).toEqual([]);
    // Still in the room and still listening.
    wire().say(all[3]);
    expect(notifications).toEqual([all[3]]);
  });

  it("ignores fields it does not know in a notification", () => {
    wire().say({
      type: "notification",
      event: "trackStarted",
      data: { track: { ...camera, bitrate: 1_700_000 }, at: 12 },
      sequence: 7,
    });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ event: "trackStarted", data: { track: { id: trackId, label: "Sam" } } });
  });
});

describe("keeping the socket alive", () => {
  beforeEach(enter);

  it("pings every ten seconds", () => {
    vi.advanceTimersByTime(10_000);
    expect(wire().sent.filter((sent) => sent.method === "ping")).toHaveLength(1);
    wire().answer("ping");
    vi.advanceTimersByTime(10_000);
    expect(wire().sent.filter((sent) => sent.method === "ping")).toHaveLength(2);
    expect(reconnecting).toBe(0);
  });

  it("treats a socket that has been silent for three pings as dropped", () => {
    vi.advanceTimersByTime(29_999);
    expect(reconnecting).toBe(0);
    vi.advanceTimersByTime(1);
    expect(reconnecting).toBe(1);
    expect(wire(0).closed).toBe(true);
  });

  it("counts anything the relay says as a sign of life", () => {
    for (let second = 0; second < 60; second += 5) {
      vi.advanceTimersByTime(5000);
      wire().say({ type: "notification", event: "speaking", data: { peerIds: [] } });
    }
    expect(reconnecting).toBe(0);
  });
});

describe("a dropped socket", () => {
  beforeEach(enter);

  /** Open the newest socket and let the relay take the peer back. */
  const resume = async (key: string) => {
    wire().open();
    wire().answer("join", joinAnswer(key));
    await settled();
  };

  it("fails what was waiting, opens a new socket and takes the peer over with the resume key", async () => {
    const waiting = signal.request("produce", {
      transportId: "t-1",
      kind: "audio",
      rtpParameters: {},
      source: "mic",
      origin: "device",
    });
    wire().drop();
    // It may or may not have been carried out; the caller is told the truth.
    expect((await failure(waiting)).code).toBe("dropped");
    expect(reconnecting).toBe(1);
    expect(endings).toEqual([]);

    vi.advanceTimersByTime(250);
    expect(wires).toHaveLength(2);
    wire().open();
    // The key, and never the token again: the token may have run out long ago.
    expect(wire().sent).toEqual([
      { type: "request", id: expect.any(Number), method: "join", data: { version: 1, resume: "resume-1" } },
    ]);
    const now = { ...joinAnswer("resume-2"), room: { peers: [kim], speaking: ["u-kim"] } };
    wire().answer("join", now);
    await settled();
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.room.speaking).toEqual(["u-kim"]);

    // Back in the room: requests and notifications flow on the new socket.
    const asked = signal.request("ping", {});
    wire().answer("ping");
    await asked;
    wire().say({ type: "notification", event: "peerLeft", data: { peerId: "u-sam" } });
    expect(notifications).toHaveLength(1);
  });

  it("holds requests made during the outage and sends them once it is back", async () => {
    wire().drop();
    const asked = signal.request("pauseTrack", { trackId: trackId as never });
    vi.advanceTimersByTime(250);
    wire().open();
    expect(wire().sent.map((sent) => sent.method)).toEqual(["join"]);
    wire().answer("join", joinAnswer("resume-2"));
    await settled();
    expect(wire().sent.map((sent) => sent.method)).toEqual(["join", "pauseTrack"]);
    wire().answer("pauseTrack");
    await asked;
  });

  it("uses the newest key when the socket drops a second time", async () => {
    wire().drop();
    vi.advanceTimersByTime(250);
    await resume("resume-2");
    wire().drop();
    vi.advanceTimersByTime(250);
    wire().open();
    expect(wire().last("join").data).toEqual({ version: 1, resume: "resume-2" });
    expect(reconnecting).toBe(2);
  });

  it("ignores whatever the old socket still says", async () => {
    const old = wire();
    old.drop();
    vi.advanceTimersByTime(250);
    await resume("resume-2");
    old.say({ type: "notification", event: "ended", data: { reason: "closed" } });
    old.drop();
    expect(endings).toEqual([]);
    expect(reconnecting).toBe(1);
  });

  it("keeps trying, waiting longer each time, while the relay cannot be reached", () => {
    wire().drop();
    const opened: number[] = [];
    const started = Date.now();
    for (let tries = 0; tries < 5; tries += 1) {
      const before = wires.length;
      while (wires.length === before) vi.advanceTimersByTime(50);
      opened.push(Date.now() - started);
      wire().drop();
    }
    expect(opened).toEqual([250, 750, 1750, 3750, 5750]);
    expect(endings).toEqual([]);
  });

  it("moves on from a try that neither opens nor fails", () => {
    wire().drop();
    vi.advanceTimersByTime(250);
    expect(wires).toHaveLength(2);
    // The second socket hangs. A third is tried all the same.
    vi.advanceTimersByTime(5000 + 500);
    expect(wires).toHaveLength(3);
    expect(wire(1).closed).toBe(true);
  });

  it("reports the room lost once the grace time is well past, and stops trying", async () => {
    wire().drop();
    const asked = failure(signal.request("ping", {}));
    // The relay keeps a peer for 15 seconds; the page tries for 5 more, in case the relay noticed late.
    for (let ms = 250; ms <= 20_000; ms += 250) {
      await vi.advanceTimersByTimeAsync(250);
      if (ms < 20_000) expect(endings, `after ${ms} ms`).toEqual([]);
      if (!wire().closed) wire().drop();
    }
    expect(endings).toEqual(["lost"]);
    expect((await asked).code).toBe("closed");
    const tried = wires.length;
    vi.advanceTimersByTime(60_000);
    expect(wires).toHaveLength(tried);
  });

  it.each([
    ["unauthorized", "lost"],
    ["expired", "lost"],
    ["version", "lost"],
    // The room was closed while we were away: that is the night being stopped.
    ["no-room", "closed"],
  ] as const)("ends at once when the relay refuses the key with %s: %s", async (code, reason) => {
    wire().drop();
    vi.advanceTimersByTime(250);
    wire().open();
    wire().refuse("join", code);
    await settled();
    expect(endings).toEqual([reason]);
    vi.advanceTimersByTime(60_000);
    expect(wires).toHaveLength(2);
  });

  it("tries again when the relay fails rather than refuses", async () => {
    wire().drop();
    vi.advanceTimersByTime(250);
    wire().open();
    wire().refuse("join", "internal");
    await settled();
    expect(endings).toEqual([]);
    vi.advanceTimersByTime(500);
    expect(wires).toHaveLength(3);
    await resume("resume-2");
    expect(resumed).toHaveLength(1);
  });

  it("is replaced by a second tab while it was away: the new socket is told so", () => {
    wire().drop();
    vi.advanceTimersByTime(250);
    wire().open();
    wire().say({ type: "notification", event: "ended", data: { reason: "elsewhere" } });
    expect(endings).toEqual(["elsewhere"]);
  });
});

describe("leaving", () => {
  it("tells the relay and ends the stay as `left`", async () => {
    await enter();
    const leaving = signal.leave();
    expect(wire().last("leave").data).toEqual({});
    wire().answer("leave");
    await leaving;
    expect(endings).toEqual(["left"]);
    expect(wire().closed).toBe(true);
    // The relay closing the socket afterwards is not a drop.
    wire().drop();
    vi.advanceTimersByTime(60_000);
    expect(wires).toHaveLength(1);
  });

  it("does not wait long for the relay's answer", async () => {
    await enter();
    const leaving = signal.leave();
    vi.advanceTimersByTime(2000);
    await leaving;
    expect(endings).toEqual(["left"]);
  });

  it("stops trying to come back when we leave during an outage", async () => {
    await enter();
    wire().drop();
    await signal.leave();
    expect(endings).toEqual(["left"]);
    vi.advanceTimersByTime(60_000);
    expect(wires).toHaveLength(1);
  });

  it("gives up a join that is still in flight", async () => {
    const joining = signal.join("page-token");
    wire().open();
    await signal.leave();
    expect((await failure(joining)).code).toBe("closed");
    expect(wire().closed).toBe(true);
    // Nobody was in the room yet.
    expect(endings).toEqual([]);
  });

  it("says goodbye without waiting when the page is closing", async () => {
    await enter();
    signal.leaveNow();
    expect(wire().last("leave").type).toBe("request");
    expect(endings).toEqual(["left"]);
  });

  it("ends only once", async () => {
    await enter();
    wire().say({ type: "notification", event: "ended", data: { reason: "removed" } });
    await signal.leave();
    signal.leaveNow();
    expect(endings).toEqual(["removed"]);
  });
});
