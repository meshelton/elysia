import { defaultReferenceTrack, defineEvent, type GameModule } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { ModulesLive, invalidModules, noModule } from "../src/modules/index.ts";
import { Modules } from "../src/services/Modules.ts";

const module = (overrides: Partial<GameModule>): GameModule => ({
  id: "darts",
  name: "Darts",
  modes: ["501"],
  feedLayout: "shared-screen",
  events: [defineEvent(`${overrides.id ?? "darts"}/Thrown`, { schema: Schema.Struct({}) })],
  rankedOutcome: true,
  referenceTrack: defaultReferenceTrack,
  highlights: () => [],
  ...overrides,
});

/** The registry a set of modules builds. */
const build = (modules: ReadonlyArray<GameModule>) =>
  Effect.runPromise(Effect.provide(Effect.service(Modules), ModulesLive(modules)));

/** The message the registry refuses a set of modules with. */
const refusal = async (modules: ReadonlyArray<GameModule>) => {
  const error = await Effect.runPromise(Effect.flip(Effect.scoped(Layer.build(ModulesLive(modules)))));
  expect(error._tag).toBe("ModulesInvalid");
  return error.message;
};

describe("the module registry", () => {
  it("returns the module for a known id", async () => {
    const darts = module({});
    const chess = module({ id: "chess", name: "Chess" });
    const modules = await build([darts, chess]);
    expect(modules.get("darts")).toBe(darts);
    expect(modules.get("chess")).toBe(chess);
    expect(modules.all).toEqual([darts, chess]);
  });

  it("returns the default for no id, an unknown id, and the default's own id", async () => {
    const modules = await build([module({})]);
    expect(modules.get(undefined)).toBe(noModule);
    expect(modules.get("removed-game")).toBe(noModule);
    expect(modules.get("none")).toBe(noModule);
    expect(modules.all).not.toContain(noModule);
  });

  it("works with no modules installed", async () => {
    const modules = await build([]);
    expect(modules.all).toEqual([]);
    expect(modules.get("darts")).toBe(noModule);
  });

  it("refuses an invalid module, saying which and why", async () => {
    expect(await refusal([module({ id: "Smash Ultimate", events: [] })])).toMatch(/"Smash Ultimate" is invalid: .*lowercase/);
    const stray = defineEvent("chess/Moved", { schema: Schema.Struct({}) });
    expect(await refusal([module({ events: [stray] })])).toMatch(/"darts" is invalid: .*"chess\/Moved" must be named "darts\/…"/);
  });

  it("refuses two modules with one id", async () => {
    expect(await refusal([module({}), module({ id: "chess" }), module({ name: "Darts again" })])).toMatch(
      /two modules share the id "darts"/,
    );
  });

  it("refuses a module that takes the default's id", async () => {
    expect(await refusal([module({ id: "none" })])).toMatch(/"none" is reserved/);
  });

  it("refuses a module event named like a core event", async () => {
    const clash = defineEvent("SessionStarted", { schema: Schema.Struct({}) });
    expect(await refusal([module({ events: [clash] })])).toMatch(/"darts" defines "SessionStarted", which is a core event/);
    // The same rule against whatever names the core has taken.
    expect(invalidModules([module({})], new Set(["darts/Thrown"]))).toMatch(/core event/);
  });

  it("refuses a module that defines one event twice", async () => {
    const thrown = defineEvent("darts/Thrown", { schema: Schema.Struct({}) });
    expect(await refusal([module({ events: [thrown, thrown] })])).toMatch(/"darts\/Thrown" twice/);
  });

  it("accepts valid modules", () => {
    expect(invalidModules([module({}), module({ id: "chess" })])).toBeUndefined();
  });
});

describe("the no-module default", () => {
  it("adds nothing game-specific", () => {
    expect(noModule.id).toBe("none");
    expect(noModule.events).toEqual([]);
    expect(noModule.modes).toEqual([]);
    expect(noModule.rankedOutcome).toBe(false);
    expect(noModule.referenceTrack).toBe(defaultReferenceTrack);
    expect(noModule.highlights([])).toEqual([]);
  });
});
