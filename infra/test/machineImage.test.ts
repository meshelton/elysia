// The machine image (a Droplet snapshot with software already installed),
// run through Alchemy's real plan/apply engine against an in-memory API.
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { cloudInit, fromImageCloudInit, mediaImageCloudInit } from "../src/cloudInit.ts";
import * as DO from "../src/digitalocean/index.ts";
import { builderName } from "../src/digitalocean/MachineImage.ts";
import { makeFakeDigitalOcean } from "./fakeDigitalOcean.ts";

const api = makeFakeDigitalOcean();
const { test } = Test.make({
  providers: DO.providers({ api: api.layer, pollMs: 1, polls: 20, deleteRetryMs: 1, deleteRetries: 20, buildPollMs: 1, buildPolls: 20 }),
});

const recipe = (images: string[]) => mediaImageCloudInit(images);

const stackWith = (name: string, images: string[]) =>
  Effect.gen(function* () {
    const vpc = yield* DO.Vpc("Vpc", { name: "t-vpc", region: "nyc3" });
    const image = yield* DO.MachineImage("Image", {
      name,
      region: "nyc3",
      baseImage: "ubuntu-24-04-x64",
      buildSize: "s-2vcpu-4gb",
      sshKeyIds: [],
      userData: recipe(images),
      ownerTag: "t-image-build",
    });
    const droplet = yield* DO.Droplet("Media", {
      name: "t-media",
      region: "nyc3",
      size: "s-4vcpu-8gb-amd",
      image: image.id as unknown as number,
      sshKeyIds: [],
      vpcId: vpc.id,
      ownerTag: "t-stack",
      userData: fromImageCloudInit(),
    });
    return { image, droplet };
  });

const reset = () => {
  for (const map of [api.vpcs, api.droplets, api.snapshots, api.tags]) map.clear();
  api.failSnapshots = false;
  api.clearCalls();
};

test.provider("builds once, is found again, is rebuilt when the recipe changes, and is deleted", (stack) =>
  Effect.gen(function* () {
    reset();
    const first = yield* stack.deploy(stackWith("t-media-aaa", ["redis:1"]));
    // The build server is gone, the snapshot is there, and the server was made from it.
    expect([...api.droplets.values()].map((d) => d.name)).toEqual(["t-media"]);
    expect([...api.snapshots.values()].map((s) => s.name)).toEqual(["t-media-aaa"]);
    expect(first.image.id).toBe(Number([...api.snapshots.keys()][0]));
    expect([...api.droplets.values()][0]!.image.slug).toBe(first.image.id);
    expect(api.tags.has("t-image-build")).toBe(false);
    // The build server was created with the recipe that powers it off.
    const builds = api.calls.filter((call) => call === "POST /v2/droplets");
    expect(builds).toHaveLength(2);

    api.clearCalls();
    yield* stack.deploy(stackWith("t-media-aaa", ["redis:1"]));
    expect(api.writes()).toEqual([]);

    // A new recipe: a new snapshot is built and the old one deleted. A server
    // that is running is left alone (a recipe change must never take a night
    // down); it is the next server to be created that starts from the new one.
    const second = yield* stack.deploy(stackWith("t-media-bbb", ["redis:2"]));
    expect([...api.snapshots.values()].map((s) => s.name)).toEqual(["t-media-bbb"]);
    expect(second.image.id).not.toBe(first.image.id);
    expect([...api.droplets.values()].map((d) => d.image.slug)).toEqual([first.image.id]);

    yield* stack.destroy();
    expect(api.snapshots.size).toBe(0);
    expect(api.droplets.size).toBe(0);
  }),
);

test.provider("a snapshot with the right name already in the account is used, not rebuilt", (stack) =>
  Effect.gen(function* () {
    reset();
    api.snapshots.set(77, { id: "77", name: "t-media-aaa", regions: ["nyc3"], created_at: "2026-12-01T00:00:00Z", resource_id: "1", resource_type: "droplet", min_disk_size: 80, size_gigabytes: 6, tags: [] });
    const out = yield* stack.deploy(stackWith("t-media-aaa", ["redis:1"]));
    expect(out.image.id).toBe(77);
    expect(api.calls.filter((call) => call === "POST /v2/droplets")).toHaveLength(1);
    yield* stack.destroy();
  }),
);

test.provider("a failed snapshot fails the deploy and no server is made from nothing", (stack) =>
  Effect.gen(function* () {
    reset();
    api.failSnapshots = true;
    const exit = yield* Effect.exit(stack.deploy(stackWith("t-media-ccc", ["redis:1"])));
    expect(exit._tag).toBe("Failure");
    expect([...api.droplets.values()].map((d) => d.name)).toEqual([builderName("t-media-ccc")]);
    // The next deploy picks the same build server up instead of making another.
    api.failSnapshots = false;
    api.clearCalls();
    yield* stack.deploy(stackWith("t-media-ccc", ["redis:1"]));
    expect(api.calls.filter((call) => call === "POST /v2/droplets")).toHaveLength(1);
    expect([...api.droplets.values()].map((d) => d.name)).toEqual(["t-media"]);
    yield* stack.destroy();
    expect(api.droplets.size).toBe(0);
  }),
);

describe("the image recipe", () => {
  it("is the media server's own setup, the images, and a power-off", () => {
    const text = recipe(["livekit/egress:v1", "redis:8"]);
    expect(text.startsWith(cloudInit("media").trimEnd())).toBe(true);
    expect(text).toContain("  - docker pull livekit/egress:v1\n  - docker pull redis:8\n");
    expect(text).toContain("power_state:\n  mode: poweroff");
    // Pulls come after Docker is installed.
    expect(text.indexOf("get.docker.com")).toBeLessThan(text.indexOf("docker pull"));
  });

  it("leaves a server made from the image nothing to install", () => {
    expect(fromImageCloudInit()).not.toContain("docker");
  });
});
