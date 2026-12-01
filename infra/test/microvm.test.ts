// Lifecycle tests for the MicroVm resource, run through Alchemy's real
// plan/apply engine against an in-memory API. Nothing is created.
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as DO from "../src/digitalocean/index.ts";
import { createBody, memoryFor } from "../src/digitalocean/MicroVm.ts";
import { makeFakeDigitalOcean } from "./fakeDigitalOcean.ts";

const api = makeFakeDigitalOcean();
const { test } = Test.make({
  providers: DO.providers({ api: api.layer, microVmPollMs: 1, microVmPolls: 20 }),
});

const IMAGE = "registry.digitalocean.com/t-registry/renderer:1";

const renderer = (overrides: Partial<DO.MicroVmProps> = {}) =>
  DO.MicroVm("Renderer", {
    name: "t-renderer",
    region: "mkc1",
    cpus: 4,
    image: IMAGE,
    idleTimeout: "1m",
    environment: { LOG_LEVEL: "info" },
    ownerTag: "t-stack",
    ...overrides,
  });

const reset = () => {
  api.microvms.clear();
  api.microvmTokens.clear();
  api.refuseMicrovmUpdates = false;
  api.failMicrovms = false;
  api.clearCalls();
};

const only = () => {
  expect(api.microvms.size).toBe(1);
  return [...api.microvms.values()][0]!;
};

test.provider("create, no-op redeploy, rename in place, replace, destroy", (stack) =>
  Effect.gen(function* () {
    reset();

    const first = yield* stack.deploy(renderer());
    const vm = only();
    expect(vm).toMatchObject({
      id: first.id,
      name: "t-renderer",
      region: "mkc1",
      size: { cpu: 4, memory: 8192 },
      source: { oci_ref: IMAGE },
      auto_pause: { idle_timeout: "1m" },
      tags: ["t-stack"],
      _environment: { LOG_LEVEL: "info" },
      _port: 8080,
    });
    // It reported "creating" with no hostname at first; the resource waited.
    expect(first.hostname).toBe(`${first.id}.mkc1.microvm.ondigitalocean.com`);
    expect(first.url).toBe(`https://${first.hostname}`);
    // One access token for callers, limited to this MicroVM.
    const tokens = api.microvmTokens.get(first.id)!;
    expect(tokens.map((t) => t.name)).toEqual(["app"]);
    expect(first.accessTokenId).toBe(tokens[0]!.id);
    expect(Redacted.value(first.accessToken)).toBe(tokens[0]!.token);

    // Deploying the same thing again changes nothing, and keeps the token.
    api.clearCalls();
    const second = yield* stack.deploy(renderer());
    expect(api.writes()).toEqual([]);
    expect(second.id).toBe(first.id);
    expect(Redacted.value(second.accessToken)).toBe(Redacted.value(first.accessToken));

    // A rename is one in-place update. The endpoint and the token stay.
    api.clearCalls();
    const third = yield* stack.deploy(renderer({ name: "t-renderer-2" }));
    expect(api.writes()).toEqual([`PATCH /v2/microvms/${first.id}`]);
    expect(third.id).toBe(first.id);
    expect(third.name).toBe("t-renderer-2");
    expect(third.hostname).toBe(first.hostname);
    expect(Redacted.value(third.accessToken)).toBe(Redacted.value(first.accessToken));
    expect(only().name).toBe("t-renderer-2");

    // A size change replaces it: the old one goes first, and the new one has
    // a new endpoint and a new token.
    api.clearCalls();
    const fourth = yield* stack.deploy(renderer({ name: "t-renderer-2", cpus: 8 }));
    expect(fourth.id).not.toBe(first.id);
    expect(api.writes()).toEqual([
      `DELETE /v2/microvms/${first.id}`,
      "POST /v2/microvms",
      `POST /v2/microvms/${fourth.id}/access_tokens`,
    ]);
    expect(only()).toMatchObject({ id: fourth.id, size: { cpu: 8, memory: 16384 } });
    expect(fourth.hostname).not.toBe(first.hostname);
    expect(Redacted.value(fourth.accessToken)).not.toBe(Redacted.value(first.accessToken));

    yield* stack.destroy();
    expect(api.microvms.size).toBe(0);
    expect(api.microvmTokens.size).toBe(0);
  }),
);

test.provider("each setting fixed at creation replaces the MicroVM", (stack) =>
  Effect.gen(function* () {
    reset();
    let last = (yield* stack.deploy(renderer())).id;
    const changes: Array<Partial<DO.MicroVmProps>> = [
      { image: `${IMAGE}-next` },
      { idleTimeout: "5m" },
      { environment: { LOG_LEVEL: "debug" } },
      { httpPort: 9000 },
      { tokenName: "api" },
    ];
    for (const change of changes) {
      const next = (yield* stack.deploy(renderer(change))).id;
      expect(next).not.toBe(last);
      expect(api.microvms.size).toBe(1);
      last = next;
    }
    expect(api.microvmTokens.get(last)!.map((t) => t.name)).toEqual(["api"]);
    yield* stack.destroy();
    expect(api.microvms.size).toBe(0);
  }),
);

test.provider("a MicroVM outside the stack with the same name is never matched", (stack) =>
  Effect.gen(function* () {
    reset();
    // Someone else's, in another region so the name is free here.
    api.microvms.set("mvm-other", {
      id: "mvm-other", name: "t-renderer", region: "elsewhere", tags: ["someone-else"],
      size: { cpu: 1, memory: 2048 }, _state: "running", _port: 80,
    });
    api.microvmTokens.set("mvm-other", []);

    const mine = yield* stack.deploy(renderer());
    expect(mine.id).not.toBe("mvm-other");

    yield* stack.destroy();
    expect([...api.microvms.keys()]).toEqual(["mvm-other"]);
    expect(api.calls.filter((c) => c.includes("mvm-other"))).toEqual([]);
  }),
);

test.provider("a MicroVM left by a deploy whose state was lost is adopted, with a fresh token", (stack) =>
  Effect.gen(function* () {
    reset();
    api.microvms.set("mvm-lost", {
      id: "mvm-lost", name: "t-renderer", region: "mkc1", tags: ["t-stack"],
      size: { cpu: 4, memory: 8192 }, _state: "paused", _port: 8080,
    });
    // Its token's value went with the lost state.
    api.microvmTokens.set("mvm-lost", [{ id: "tok-lost", name: "app", token: "doo_v1_lost" }]);

    const adopted = yield* stack.deploy(renderer());
    expect(adopted.id).toBe("mvm-lost");
    expect(api.writes().filter((c) => c === "POST /v2/microvms")).toEqual([]);
    const tokens = api.microvmTokens.get("mvm-lost")!;
    expect(tokens.map((t) => t.id)).toEqual([adopted.accessTokenId]);
    expect(adopted.accessTokenId).not.toBe("tok-lost");

    yield* stack.destroy();
    expect(api.microvms.size).toBe(0);
  }),
);

test.provider("a MicroVM that fails to start fails the deploy, and the next deploy replaces it", (stack) =>
  Effect.gen(function* () {
    reset();
    api.failMicrovms = true;
    const exit = yield* Effect.exit(stack.deploy(renderer()));
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("MicroVmFailed");
    const failed = only().id;

    api.failMicrovms = false;
    const healthy = yield* stack.deploy(renderer());
    expect(healthy.id).not.toBe(failed);
    expect([...api.microvms.keys()]).toEqual([healthy.id]);

    yield* stack.destroy();
    expect(api.microvms.size).toBe(0);
  }),
);

test.provider("a rename the API refuses fails the deploy and leaves the MicroVM as it was", (stack) =>
  Effect.gen(function* () {
    reset();
    const first = yield* stack.deploy(renderer());

    // What the live API did on 2026-12-01: 405 to every update.
    api.refuseMicrovmUpdates = true;
    const exit = yield* Effect.exit(stack.deploy(renderer({ name: "t-renderer-2" })));
    expect(exit._tag).toBe("Failure");
    expect(only()).toMatchObject({ id: first.id, name: "t-renderer" });

    api.refuseMicrovmUpdates = false;
    yield* stack.destroy();
    expect(api.microvms.size).toBe(0);
  }),
);

describe("MicroVM request body", () => {
  it("pairs memory with the vCPU count the way the API demands", () => {
    expect([1, 2, 4, 8, 16].map(memoryFor)).toEqual([2048, 4096, 8192, 16384, 32768]);
  });

  it("leaves DigitalOcean's defaults alone when nothing is asked for", () => {
    const body = createBody({ name: "r", region: "mkc1", cpus: 2, image: IMAGE, ownerTag: "t" });
    expect(body).toEqual({
      name: "r",
      region: "mkc1",
      size: { cpu: 2, memory: 4096 },
      source: { oci_ref: IMAGE },
      http_port: 8080,
      tags: ["t"],
    });
  });
});
