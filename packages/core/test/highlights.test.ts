import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { ClipLayout, highlightSuggestions, highlightWindow, layoutPresets, newId, type LayoutTrack } from "../src/index.ts";

const game = (): LayoutTrack => ({ trackId: newId(), kind: "game", width: 1920, height: 1080, hasAudio: true });
const cam = (): LayoutTrack => ({ trackId: newId(), kind: "camera", width: 1280, height: 720, hasAudio: false });
const mic = (): LayoutTrack => ({ trackId: newId(), kind: "mic", hasAudio: true });
const gameSound = (): LayoutTrack => ({ trackId: newId(), kind: "game", hasAudio: true });

/** Every box lies inside the frame, and the layout is one the API accepts. */
const expectValid = (layout: ClipLayout, tracks: ReadonlyArray<LayoutTrack>) => {
  expect(() => Schema.decodeUnknownSync(ClipLayout)(layout)).not.toThrow();
  for (const box of layout.cams) {
    const track = tracks.find((t) => t.trackId === box.trackId)!;
    const h = (box.w * (track.height! / track.width!) * 16) / 9;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.w).toBeLessThanOrEqual(1.0001);
    expect(box.y + h).toBeLessThanOrEqual(1.0001);
  }
};

describe("the window around a moment", () => {
  it("runs from 8 seconds before to 3 after", () => {
    expect(highlightWindow(100, 600)).toEqual({ start: 92, end: 103 });
  });
  it("stays inside the session at both ends", () => {
    expect(highlightWindow(2, 600)).toEqual({ start: 0, end: 5 });
    expect(highlightWindow(599, 600)).toEqual({ start: 591, end: 600 });
  });
  it("still has some length in a very short session", () => {
    const window = highlightWindow(0.2, 0.5, { before: 0, after: 0 });
    expect(window.end).toBeGreaterThan(window.start);
  });
});

describe("ready-made layouts", () => {
  it("offers only game-and-cameras for one shared screen, with every camera in a row and all sound", () => {
    const tracks = [game(), cam(), cam(), mic(), gameSound()];
    const presets = layoutPresets(tracks);
    expect(presets.map((p) => p.id)).toEqual(["game-and-cameras"]);
    const { layout } = presets[0]!;
    expect(layout.gameTrackId).toBe(tracks[0]!.trackId);
    expect(layout.cams.map((c) => c.trackId)).toEqual([tracks[1]!.trackId, tracks[2]!.trackId]);
    // The game's own sound, the mic and the separate game sound; not the silent cameras.
    expect(layout.audioTrackIds).toEqual([tracks[0]!.trackId, tracks[3]!.trackId, tracks[4]!.trackId]);
    expect(layout.cams[0]!.x).toBeLessThan(layout.cams[1]!.x);
    expectValid(layout, tracks);
  });

  it("never offers a game feed's sound-only track as a picture", () => {
    const tracks = [gameSound(), cam()];
    expect(layoutPresets(tracks).map((p) => p.id)).toEqual(["cameras-only"]);
  });

  it("offers side by side and picture in picture when there are several game feeds", () => {
    const tracks = [game(), game(), cam(), cam(), mic()];
    const presets = layoutPresets(tracks);
    expect(presets.map((p) => p.id)).toEqual(["game-and-cameras", "side-by-side", "picture-in-picture"]);

    const side = presets[1]!.layout;
    expect(side.gameTrackId).toBeUndefined();
    const [left, right] = side.cams;
    expect([left!.trackId, right!.trackId]).toEqual([tracks[0]!.trackId, tracks[1]!.trackId]);
    expect([left!.x, left!.w, right!.x, right!.w]).toEqual([0, 0.5, 0.5, 0.5]);
    expect(left!.y).toBeCloseTo(0.25);
    expect(side.cams).toHaveLength(4);

    const pip = presets[2]!.layout;
    expect(pip.gameTrackId).toBe(tracks[0]!.trackId);
    expect(pip.cams[0]!.trackId).toBe(tracks[1]!.trackId);
    expect(pip.cams[0]!.x).toBeGreaterThan(0.6);
    for (const preset of presets) expectValid(preset.layout, tracks);
  });

  it("puts the chosen feed first", () => {
    const tracks = [game(), game()];
    const presets = layoutPresets(tracks, tracks[1]!.trackId);
    expect(presets[0]!.layout.gameTrackId).toBe(tracks[1]!.trackId);
    expect(presets[2]!.layout.cams[0]!.trackId).toBe(tracks[0]!.trackId);
  });

  it("fits four feeds in a grid, and never asks for more boxes than a clip can hold", () => {
    const tracks = [game(), game(), game(), game(), ...Array.from({ length: 9 }, cam)];
    for (const preset of layoutPresets(tracks)) {
      expect(preset.layout.cams.length).toBeLessThanOrEqual(8);
      expectValid(preset.layout, tracks);
    }
    const side = layoutPresets(tracks)[1]!.layout.cams.slice(0, 4);
    expect(side.map((box) => [box.x, box.y])).toEqual([[0, 0], [0.5, 0], [0, 0.5], [0.5, 0.5]]);
  });

  it("offers nothing when there is nothing to show", () => {
    expect(layoutPresets([mic()])).toEqual([]);
  });
});

describe("suggested clips", () => {
  const tracks = [game(), cam(), mic()];
  const marker = (at: number, label = "Clip that!") => ({ markerId: newId(), at, label });

  it("makes one per marker, in time order, each a request the API accepts", () => {
    const late = marker(300, "What a save");
    const early = marker(40);
    const suggestions = highlightSuggestions({ duration: 600, tracks, markers: [late, early] });
    expect(suggestions.map((s) => [s.id, s.label, s.start, s.end])).toEqual([
      [`marker:${early.markerId}`, "Clip that!", 32, 43],
      [`marker:${late.markerId}`, "What a save", 292, 303],
    ]);
    for (const s of suggestions) expectValid(s.layout, tracks);
  });

  it("uses the layout asked for when the tracks allow it", () => {
    const pov = [game(), game(), cam()];
    const [suggestion] = highlightSuggestions({ duration: 60, tracks: pov, markers: [marker(30)], presetId: "side-by-side" });
    expect(suggestion!.layout.gameTrackId).toBeUndefined();
    expect(suggestion!.layout.cams.slice(0, 2).map((c) => c.trackId)).toEqual([pov[0]!.trackId, pov[1]!.trackId]);
  });

  it("ignores markers outside the session, and suggests nothing with nothing to show", () => {
    expect(highlightSuggestions({ duration: 60, tracks, markers: [marker(61), marker(-1)] })).toEqual([]);
    expect(highlightSuggestions({ duration: 60, tracks: [mic()], markers: [marker(5)] })).toEqual([]);
  });

  it("shows only the cameras a module's highlight names, and keeps all the sound", () => {
    const [g, a, b, m] = [game(), cam(), cam(), mic()];
    const [suggestion] = highlightSuggestions({
      duration: 600,
      tracks: [g, a, b, m],
      markers: [],
      moduleHighlights: [{ at: 100, label: "KO", trackIds: [b.trackId] }],
    });
    expect(suggestion).toMatchObject({ source: "module", label: "KO", start: 92, end: 103 });
    expect(suggestion!.layout.gameTrackId).toBe(g.trackId);
    expect(suggestion!.layout.cams.map((c) => c.trackId)).toEqual([b.trackId]);
    expect(suggestion!.layout.audioTrackIds).toEqual([g.trackId, m.trackId]);
  });
});
