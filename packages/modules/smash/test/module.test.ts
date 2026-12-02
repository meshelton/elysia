import { coreEventDefinitions, invalidModule, makeRegistry } from "@smash-clips/core";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { KO, gameObservations, observationKeyPart, observationKinds, observe, readObservation, smashEvents, smashModule } from "../src/index.ts";
import { duel } from "./support.ts";

describe("the Smash module", () => {
  it("fits the module interface: its own namespace, three modes, a shared screen, a ranked outcome", () => {
    expect(invalidModule(smashModule)).toBeUndefined();
    expect(smashModule).toMatchObject({ id: "smash", modes: ["1v1", "ffa", "2v2"], feedLayout: "shared-screen", rankedOutcome: true });
    expect(smashEvents.every((event) => event.type.startsWith("smash/") && event.version === 1)).toBe(true);
    expect(() => makeRegistry([...coreEventDefinitions, ...smashEvents])).not.toThrow();
  });

  it("checks its events' payloads", () => {
    const registry = makeRegistry([...coreEventDefinitions, ...smashEvents]);
    expect(() => registry.make(KO, { at: 12, port: 2, runId: "live" }, { cause: { _tag: "System" } })).not.toThrow();
    expect(() => registry.make(KO, { at: 12, port: 9, runId: "live" }, { cause: { _tag: "System" } })).toThrow();
    expect(() => registry.make(KO, { at: -1, port: 2, runId: "live" }, { cause: { _tag: "System" } })).toThrow();
  });
});

describe("the observation spec", () => {
  it("is plain JSON: what the synthetic detector sends survives a round trip and is understood", () => {
    for (const observation of gameObservations(duel(100))) {
      const wire = JSON.parse(JSON.stringify(observation));
      expect(wire).toEqual(observation);
      expect(readObservation(wire), observation.kind).toBeDefined();
    }
  });

  it("go and game-set carry no data, so sound can report them as well as a picture", () => {
    expect(Schema.decodeUnknownSync(observationKinds.go)({})).toEqual({});
    expect(Schema.decodeUnknownSync(observationKinds["game-set"])({})).toEqual({});
  });

  it("refuses data that does not fit, and tells two KOs of one instant apart by port", () => {
    expect(readObservation({ kind: "hud", at: 1, data: { meters: [{ port: 0 }] } })).toBeUndefined();
    expect(readObservation({ kind: "results", at: 1, data: { players: [{ port: 1, place: 1 }] } })).toBeUndefined();
    expect(readObservation({ kind: "screen", at: 1, data: { state: "credits" } })).toBeUndefined();
    expect(observationKeyPart(observe("ko", 5, { port: 3 }))).toBe("3");
    expect(observationKeyPart(observe("go", 5, {}))).toBeUndefined();
  });
});
