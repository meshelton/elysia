import { describe, expect, it } from "vitest";
import { BITS, CELLS, cellsOf, epochOf, readTick, TICK_MS, tickOf } from "../src/spike/stamp.ts";

/** Render cells to a row of grey pixels, optionally blurred and dimmed like encoded video. */
const render = (cells: number[], width: number, degrade = false): number[] => {
  const row = Array.from({ length: width }, (_, x) => (cells[Math.floor((x / width) * CELLS)] ? 235 : 16));
  if (!degrade) return row;
  return row.map((_, x) => {
    const window = row.slice(Math.max(0, x - 6), x + 7);
    return window.reduce((a, b) => a + b, 0) / window.length + (x % 3) * 4 - 4;
  });
};

describe("time stamp strip", () => {
  const now = 1796100123456;

  it("round-trips a time through cells and pixels", () => {
    const tick = tickOf(now);
    expect(readTick(render(cellsOf(tick), 1280))).toBe(tick);
    expect(epochOf(tick, now + 5000)).toBe(Math.floor(now / TICK_MS) * TICK_MS);
  });

  it("survives blur, noise and a width that does not divide evenly", () => {
    for (const width of [1280, 1273, 640, 333]) {
      for (const time of [now, now + 50, now + 12345, now + 3_600_000]) {
        expect(readTick(render(cellsOf(tickOf(time)), width, true)), `${width} ${time}`).toBe(tickOf(time));
      }
    }
  });

  it("changes every tick and is steady within one", () => {
    expect(tickOf(now + TICK_MS)).toBe(tickOf(now) + 1);
    expect(tickOf(Math.floor(now / TICK_MS) * TICK_MS + TICK_MS - 1)).toBe(tickOf(now));
  });

  it("returns undefined for a frame without the marker", () => {
    expect(readTick(new Array(1280).fill(16))).toBeUndefined();
    expect(readTick(new Array(1280).fill(235))).toBeUndefined();
  });

  it("resolves the counter's wrap-around to the nearest time", () => {
    const period = 2 ** BITS * TICK_MS;
    const justAfterWrap = Math.ceil(now / period) * period + 100;
    expect(epochOf(tickOf(justAfterWrap), justAfterWrap - 500)).toBe(justAfterWrap);
  });
});
