/**
 * A machine-readable time stamp drawn into video, so a recording can be
 * checked against the clock without reading digits.
 *
 * The strip is a row of black and white cells. The first two cells are a
 * fixed white-black marker; the rest are the bits of a counter that ticks
 * every `TICK_MS`, most significant bit first.
 */
export const TICK_MS = 50;
export const BITS = 30;
export const MARKER = [1, 0] as const;
export const CELLS = MARKER.length + BITS;

/** The counter value for a wall-clock time in milliseconds. */
export const tickOf = (epochMs: number): number => Math.floor(epochMs / TICK_MS) % 2 ** BITS;

/** The cells for a counter value: marker first, then the bits. */
export const cellsOf = (tick: number): number[] => [
  ...MARKER,
  ...Array.from({ length: BITS }, (_, i) => (Math.floor(tick / 2 ** (BITS - 1 - i)) % 2 === 1 ? 1 : 0)),
];

/**
 * Read a counter back from one row of grey pixels (0-255) spanning the strip.
 * Returns undefined when the marker is missing, e.g. on a frame that is not the strip.
 */
export const readTick = (row: ArrayLike<number>): number | undefined => {
  const width = row.length / CELLS;
  const cell = (i: number) => {
    // Average the middle half of the cell, away from the blurred edges.
    const from = Math.floor((i + 0.25) * width);
    const to = Math.max(from + 1, Math.floor((i + 0.75) * width));
    let sum = 0;
    for (let x = from; x < to; x++) sum += row[x] ?? 0;
    return sum / (to - from) > 127 ? 1 : 0;
  };
  if (cell(0) !== MARKER[0] || cell(1) !== MARKER[1]) return undefined;
  let tick = 0;
  for (let i = 0; i < BITS; i++) tick = tick * 2 + cell(MARKER.length + i);
  return tick;
};

/**
 * The wall-clock time in milliseconds a counter value stands for, given a
 * time known to be within a few hours of it (the counter wraps every ~620 days).
 */
export const epochOf = (tick: number, near: number): number => {
  const period = 2 ** BITS * TICK_MS;
  const base = Math.floor(near / period) * period;
  const candidates = [base - period, base, base + period].map((b) => b + tick * TICK_MS);
  return candidates.reduce((best, c) => (Math.abs(c - near) < Math.abs(best - near) ? c : best));
};

/** Draw the strip for `epochMs` across the whole canvas. */
export const drawStamp = (context: CanvasRenderingContext2D, epochMs: number): void => {
  const { width, height } = context.canvas;
  const cells = cellsOf(tickOf(epochMs));
  const cellWidth = width / CELLS;
  cells.forEach((bit, i) => {
    context.fillStyle = bit ? "#fff" : "#000";
    context.fillRect(Math.floor(i * cellWidth), 0, Math.ceil(cellWidth), height);
  });
};
