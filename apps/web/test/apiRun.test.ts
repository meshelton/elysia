// The typed client against real HTTP responses: a failed call must reject
// with the endpoint's own error, because pages decide what to do from its tag.
import { afterEach, expect, it, vi } from "vitest";
import { run } from "../src/api.ts";

const respond = (status: number, body: unknown) => {
  // The client builds request URLs from the page's address.
  vi.stubGlobal("location", { origin: "http://localhost", href: "http://localhost/" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })),
  );
};

afterEach(() => vi.unstubAllGlobals());

it("resolves with the decoded answer", async () => {
  respond(200, []);
  expect(await run((api) => api.sessions.list())).toEqual([]);
  // The request went to a full URL on the page's origin.
  expect(String(vi.mocked(fetch).mock.calls[0]![0])).toBe("http://localhost/api/sessions");
});

it("rejects with the endpoint's error, tag first, when signed out", async () => {
  respond(401, { _tag: "Unauthorized" });
  await expect(run((api) => api.account.me())).rejects.toMatchObject({ _tag: "Unauthorized" });
});

it("rejects with NotFound for a missing session", async () => {
  respond(404, { _tag: "NotFound" });
  await expect(
    run((api) => api.sessions.get({ params: { sessionId: "0193f1a0-0000-4000-8000-000000000000" as never } })),
  ).rejects.toMatchObject({ _tag: "NotFound" });
});
