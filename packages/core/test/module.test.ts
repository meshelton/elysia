import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { defaultReferenceTrack, defineEvent, invalidModule, newId, type AssembledTrack, type GameModule } from "../src/index.ts";

const track = (kind: AssembledTrack["kind"]): AssembledTrack => ({
  trackId: newId(),
  kind,
  label: kind,
  offset: 0,
  original: `sessions/x/original/${kind}.mp4`,
  hasAudio: kind !== "camera",
});

const module = (overrides: Partial<GameModule>): GameModule => ({
  id: "stub",
  name: "Stub",
  modes: [],
  feedLayout: "shared-screen",
  events: [],
  rankedOutcome: false,
  referenceTrack: defaultReferenceTrack,
  highlights: () => [],
  ...overrides,
});

describe("game modules", () => {
  it("with no module, time zero is the first game track, else the first track", () => {
    const cam = track("camera");
    const game = track("game");
    expect(defaultReferenceTrack([cam, game, track("game")])).toBe(game);
    expect(defaultReferenceTrack([cam, track("mic")])).toBe(cam);
    expect(defaultReferenceTrack([])).toBeUndefined();
  });

  it("requires a module's events to be under its own namespace", () => {
    const own = defineEvent("stub/Scored", { schema: Schema.Struct({}) });
    const stray = defineEvent("Scored", { schema: Schema.Struct({}) });
    expect(invalidModule(module({ events: [own] }))).toBeUndefined();
    expect(invalidModule(module({ events: [own, stray] }))).toMatch(/must be named "stub\/…"/);
    expect(invalidModule(module({ id: "Smash Ultimate" }))).toMatch(/lowercase/);
  });
});
