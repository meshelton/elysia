// The clip renderer's part of the stack: the registry and image resources,
// run through Alchemy's real plan/apply engine against an in-memory API and a
// stand-in for the Docker CLI, and the plain pieces of infra/src/Renderer.ts.
// Nothing is created, built or pushed.
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as DO from "../src/digitalocean/index.ts";
import { dockerConfigFor } from "../src/digitalocean/RegistryImage.ts";
import { registryName, RENDERER_SOURCES, rendererEnvironment, rendererTag } from "../src/Renderer.ts";
import { idleTimeout } from "../src/settings.ts";
import { makeFakeDigitalOcean } from "./fakeDigitalOcean.ts";

const api = makeFakeDigitalOcean();

/** What the stand-in Docker CLI was asked to do, and what it was signed in with. */
const docker: Array<{ args: ReadonlyArray<string>; config?: string }> = [];
let refusePush = false;
const fakeDocker: DO.DockerRunner = async (args, env) => {
  const config = env?.DOCKER_CONFIG ? readFileSync(join(env.DOCKER_CONFIG, "config.json"), "utf8") : undefined;
  docker.push({ args, ...(config === undefined ? {} : { config }) });
  if (args[0] === "push" && refusePush) throw new Error("docker push failed: unauthorized");
};

const { test } = Test.make({
  providers: DO.providers({ api: api.layer, microVmPollMs: 1, microVmPolls: 20, docker: fakeDocker }),
});

const reset = () => {
  api.registries.clear();
  api.microvms.clear();
  api.microvmTokens.clear();
  api.clearCalls();
  docker.length = 0;
  refusePush = false;
};

/** The renderer's half of the real stack, with the local image build left out. */
const renderer = (overrides: { tag?: string; sourceId?: string; region?: string } = {}) =>
  Effect.gen(function* () {
    const tag = overrides.tag ?? "aaa111";
    const registry = yield* DO.ContainerRegistry("Registry", {
      name: "t-registry",
      region: overrides.region ?? "mkc1",
    });
    const image = yield* DO.RegistryImage("Image", {
      registry: registry.prefix,
      repository: "renderer",
      tag,
      source: `t-renderer:${tag}`,
      sourceId: overrides.sourceId ?? "sha256:one",
    });
    const vm = yield* DO.MicroVm("Renderer", {
      name: "t-renderer",
      region: "mkc1",
      cpus: 4,
      image: DO.registryRef({ registry: "registry.digitalocean.com/t-registry", repository: "renderer", tag }),
      after: image.imageRef,
      idleTimeout: "1m",
      ownerTag: "t-stack",
    });
    return { registry, image, vm };
  });

test.provider("registry, push, then the MicroVM; a new tag pushes again and replaces the MicroVM", (stack) =>
  Effect.gen(function* () {
    reset();
    const first = yield* stack.deploy(renderer());
    expect(first.registry).toMatchObject({ name: "t-registry", prefix: "registry.digitalocean.com/t-registry" });
    expect([...api.registries.values()]).toMatchObject([{ name: "t-registry", region: "mkc1", _tier: "starter" }]);
    expect(first.image.imageRef).toBe("registry.digitalocean.com/t-registry/renderer:aaa111");

    // Tagged for the registry and pushed, signed in with the API token as
    // both user name and password, from a configuration of its own.
    expect(docker.map((call) => call.args)).toEqual([
      ["tag", "t-renderer:aaa111", "registry.digitalocean.com/t-registry/renderer:aaa111"],
      ["push", "registry.digitalocean.com/t-registry/renderer:aaa111"],
    ]);
    expect(docker[0]!.config).toBeUndefined();
    expect(JSON.parse(docker[1]!.config!)).toEqual({
      auths: { "registry.digitalocean.com": { auth: Buffer.from("fake-token:fake-token").toString("base64") } },
    });
    // The token is in no command line.
    expect(JSON.stringify(docker.map((call) => call.args))).not.toContain("fake-token");

    // In order: the registry exists before the push, and the image is there
    // before the MicroVM is created from it.
    expect(api.writes()).toEqual([
      "POST /v2/registries",
      "POST /v2/microvms",
      `POST /v2/microvms/${first.vm.id}/access_tokens`,
    ]);
    expect([...api.microvms.values()][0]).toMatchObject({
      source: { oci_ref: "registry.digitalocean.com/t-registry/renderer:aaa111" },
    });

    // The same again: nothing is written, pushed or replaced.
    api.clearCalls();
    docker.length = 0;
    const second = yield* stack.deploy(renderer());
    expect(api.writes()).toEqual([]);
    expect(docker).toEqual([]);
    expect(second.vm.id).toBe(first.vm.id);

    // New sources, so a new tag: pushed, and the MicroVM is replaced by one
    // made from it, with a new address.
    api.clearCalls();
    const third = yield* stack.deploy(renderer({ tag: "bbb222", sourceId: "sha256:two" }));
    expect(docker.map((call) => call.args)).toEqual([
      ["tag", "t-renderer:bbb222", "registry.digitalocean.com/t-registry/renderer:bbb222"],
      ["push", "registry.digitalocean.com/t-registry/renderer:bbb222"],
    ]);
    expect(api.writes()).toEqual([
      `DELETE /v2/microvms/${first.vm.id}`,
      "POST /v2/microvms",
      `POST /v2/microvms/${third.vm.id}/access_tokens`,
    ]);
    expect(third.vm.id).not.toBe(first.vm.id);
    expect(third.vm.url).not.toBe(first.vm.url);
    expect([...api.microvms.values()]).toMatchObject([
      { id: third.vm.id, source: { oci_ref: "registry.digitalocean.com/t-registry/renderer:bbb222" } },
    ]);

    yield* stack.destroy();
    expect(api.registries.size).toBe(0);
    expect(api.microvms.size).toBe(0);
  }),
);

test.provider("a registry left by a deploy whose state was lost is adopted", (stack) =>
  Effect.gen(function* () {
    reset();
    api.registries.set("t-registry", { name: "t-registry", region: "mkc1", created_at: "2026-12-01T00:00:00Z" });
    yield* stack.deploy(renderer());
    expect(api.writes().filter((call) => call === "POST /v2/registries")).toEqual([]);
    yield* stack.destroy();
    expect(api.registries.size).toBe(0);
  }),
);

test.provider("a push that fails fails the deploy before any MicroVM is created, without the token in the error", (stack) =>
  Effect.gen(function* () {
    reset();
    refusePush = true;
    const exit = yield* Effect.exit(stack.deploy(renderer()));
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("RegistryPushFailed");
    expect(JSON.stringify(exit)).not.toContain("fake-token");
    expect(api.microvms.size).toBe(0);

    // The next deploy pushes and carries on.
    refusePush = false;
    const healthy = yield* stack.deploy(renderer());
    expect(api.microvms.size).toBe(1);
    expect(healthy.image.imageRef).toBe("registry.digitalocean.com/t-registry/renderer:aaa111");
    yield* stack.destroy();
    expect(api.registries.size).toBe(0);
  }),
);

describe("the renderer's image tag", () => {
  /** A stand-in repository holding just the files the image is made from. */
  const repository = () => {
    const root = mkdtempSync(join(tmpdir(), "renderer-tag-"));
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    write("Dockerfile.renderer", "FROM node:26-slim\n");
    write("apps/renderer/package.json", "{}");
    write("apps/renderer/src/main.ts", "console.log(1);\n");
    write("packages/clipper/package.json", "{}");
    write("packages/clipper/src/args.ts", "export const a = 1;\n");
    return { root, write };
  };

  it("is the same for the same sources, and changes with any of them", () => {
    const { root, write } = repository();
    try {
      const tag = rendererTag(root);
      expect(tag).toMatch(/^[0-9a-f]{12}$/);
      expect(rendererTag(root)).toBe(tag);

      // The clipper's code is in the image, so a change to it is a new image.
      write("packages/clipper/src/args.ts", "export const a = 2;\n");
      const changed = rendererTag(root);
      expect(changed).not.toBe(tag);

      write("apps/renderer/src/extra.ts", "");
      expect(rendererTag(root)).not.toBe(changed);

      // What is not in the image does not count.
      const before = rendererTag(root);
      write("apps/renderer/test/renderer.test.ts", "// a test");
      write("apps/server/src/app/main.ts", "// the API");
      expect(rendererTag(root)).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("covers exactly what Dockerfile.renderer copies into the image", () => {
    const dockerfile = readFileSync(new URL("../../Dockerfile.renderer", import.meta.url), "utf8");
    const copied = [...dockerfile.matchAll(/^COPY (\S+) /gm)].map((match) => match[1]!);
    expect([...copied, "Dockerfile.renderer"].sort()).toEqual([...RENDERER_SOURCES].sort());
    // And the real repository gives a tag.
    expect(rendererTag()).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe("the renderer's settings", () => {
  it("names the registry after the stack and the domain, the same every time", () => {
    const name = registryName("sc2-spike", "example.com");
    expect(name).toMatch(/^sc2-spike-[0-9a-f]{6}$/);
    expect(registryName("sc2-spike", "example.com")).toBe(name);
    expect(registryName("sc2-spike", "example.org")).not.toBe(name);
  });

  it("starts the container with the port and the warm memory, and no secret", () => {
    expect(rendererEnvironment(1500)).toEqual({ PORT: "8080", RENDER_WARM_MB: "1500" });
  });

  it("refuses an idle timeout under a minute, which pauses a MicroVM in the middle of a render", () => {
    expect(idleTimeout("1m")).toBe("1m");
    expect(idleTimeout("90s")).toBe("90s");
    expect(idleTimeout("2h")).toBe("2h");
    for (const bad of ["30s", "59s", "0m", "3h", "1", "soon", ""]) {
      expect(() => idleTimeout(bad), bad).toThrow(/SC_RENDERER_IDLE/);
    }
  });

  it("signs Docker in with the token as user name and password", () => {
    expect(JSON.parse(dockerConfigFor("abc"))).toEqual({
      auths: { "registry.digitalocean.com": { auth: Buffer.from("abc:abc").toString("base64") } },
    });
  });
});
