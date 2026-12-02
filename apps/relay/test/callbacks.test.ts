import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Id, RELAY_CALLBACK_PATH, RELAY_SIGNATURE_HEADER, type RelayCallback, verifyRelayRequest } from "@smash-clips/core";
import { CallbackQueue, httpCallbackSender } from "../src/callbacks.ts";

const ROOM = Id.make("99999999-9999-4999-8999-999999999999");
const emptied = (at: number): RelayCallback => ({ version: 1, id: `room:${ROOM}:emptied:${at}`, run: "1796000000000", event: "room-emptied", room: ROOM, emptiedAtMs: at });

describe("the callback queue", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** A sender whose answers are scripted, and which notes when it was called. */
  const scripted = (answers: (number | undefined | "throw")[]) => {
    const calls: { at: number; id: string }[] = [];
    const send = vi.fn(async (callback: RelayCallback) => {
      calls.push({ at: Date.now(), id: callback.id });
      const answer = answers.shift();
      if (answer === "throw") throw new Error("boom");
      return answer;
    });
    return { send, calls };
  };

  it("sends at once and forgets a callback the API acknowledged", async () => {
    const { send, calls } = scripted([204]);
    const queue = new CallbackQueue(send, () => {});
    queue.push(emptied(1));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(queue.pending).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(1);
    expect(queue.acknowledged).toBe(1);
  });

  it("tries again after 1, 2, 4, 8, 16, 30, 30 seconds while there is no answer, a 5xx or a 401", async () => {
    vi.setSystemTime(0);
    const { send, calls } = scripted([undefined, 500, 401, "throw", 503, undefined, 502, 204]);
    const complaints: string[] = [];
    const queue = new CallbackQueue(send, (message) => complaints.push(message));
    queue.push(emptied(1));
    await vi.advanceTimersByTimeAsync(200_000);
    expect(calls.map((c) => c.at)).toEqual([0, 1000, 3000, 7000, 15_000, 31_000, 61_000, 91_000]);
    expect(queue.pending).toBe(0);
    expect(queue.retries).toBe(7);
    expect(complaints[0]).toContain("no answer");
  });

  it("drops a callback the API says it cannot read, loudly", async () => {
    for (const status of [400, 422]) {
      const { send, calls } = scripted([status]);
      const complaints: string[] = [];
      const queue = new CallbackQueue(send, (message) => complaints.push(message));
      queue.push(emptied(1));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toHaveLength(1);
      expect(queue.pending).toBe(0);
      expect(queue.dropped).toBe(1);
      expect(complaints.join(" ")).toContain(String(status));
    }
  });

  it("retries each callback by itself: one that is stuck does not hold the others", async () => {
    const answers = new Map<string, (number | undefined)[]>([
      [emptied(1).id, [undefined, undefined, 204]],
      [emptied(2).id, [204]],
    ]);
    const order: string[] = [];
    const queue = new CallbackQueue(async (callback) => {
      order.push(callback.id);
      return answers.get(callback.id)!.shift();
    }, () => {});
    queue.push(emptied(1));
    queue.push(emptied(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.pending).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(queue.pending).toBe(0);
    expect(order).toEqual([emptied(1).id, emptied(2).id, emptied(1).id, emptied(1).id]);
  });

  it("keeps one entry for a fact told twice while it waits, and sends the newer body", async () => {
    const bodies: number[] = [];
    let up = false;
    const queue = new CallbackQueue(async (callback) => {
      if (callback.event === "room-emptied") bodies.push(callback.emptiedAtMs);
      return up ? 204 : undefined;
    }, () => {});
    const first = emptied(1);
    queue.push(first);
    queue.push({ ...first, emptiedAtMs: 2 } as RelayCallback);
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.pending).toBe(1);
    up = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(bodies).toEqual([1, 2]);
    expect(queue.pending).toBe(0);
  });

  it("stops trying when told to", async () => {
    const { send, calls } = scripted([undefined]);
    const queue = new CallbackQueue(send, () => {});
    queue.push(emptied(1));
    await vi.advanceTimersByTimeAsync(0);
    queue.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
    expect(queue.pending).toBe(0);
  });
});

describe("the callback as it is sent", () => {
  const SECRET = "a-secret-of-at-least-thirty-two-characters";

  it("is a POST to the API's webhook path whose signature the API can check", async () => {
    const seen: { method?: string; url?: string; signature?: string; body: string }[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        seen.push({ method: request.method, url: request.url, signature: request.headers[RELAY_SIGNATURE_HEADER] as string, body: Buffer.concat(chunks).toString() });
        response.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const status = await httpCallbackSender(`http://127.0.0.1:${port}`, SECRET)(emptied(7));
      expect(status).toBe(204);
      const request = seen[0]!;
      expect([request.method, request.url]).toEqual(["POST", RELAY_CALLBACK_PATH]);
      expect(JSON.parse(request.body)).toEqual(emptied(7));
      const signed = { direction: "callback" as const, method: "POST", path: RELAY_CALLBACK_PATH, body: request.body };
      expect(await verifyRelayRequest(SECRET, signed, request.signature, Date.now())).toBe(true);
      // Signed as a callback: it cannot be replayed as a command, and not with another secret.
      expect(await verifyRelayRequest(SECRET, { ...signed, direction: "command" }, request.signature, Date.now())).toBe(false);
      expect(await verifyRelayRequest("b".repeat(40), signed, request.signature, Date.now())).toBe(false);
    } finally {
      server.close();
    }
  });

  it("answers undefined, not an exception, when the API cannot be reached", async () => {
    expect(await httpCallbackSender("http://127.0.0.1:1", SECRET)(emptied(7))).toBeUndefined();
  });
});
