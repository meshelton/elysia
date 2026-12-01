/**
 * Times as the viewer shows them: `m:ss.cc`, or `h:mm:ss.cc` past an hour.
 * `precise: false` drops the hundredths (marker lists, clip lengths at a glance).
 * A time that is not set yet shows as `--`.
 */
export const formatTime = (seconds: number | null | undefined, precise = true): string => {
  if (seconds == null || !Number.isFinite(seconds)) return "--";
  // Round first, so 59.999 becomes 1:00.00 and never 0:60.00.
  const total = precise ? Math.round(Math.max(0, seconds) * 100) / 100 : Math.floor(Math.max(0, seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total - h * 3600 - m * 60;
  const ss = precise ? s.toFixed(2).padStart(5, "0") : String(s).padStart(2, "0");
  return (h ? `${h}:${String(m).padStart(2, "0")}` : `${m}`) + `:${ss}`;
};

/** A position as a percentage of the timeline, kept inside 0..100. */
export const percentOf = (time: number, total: number): number =>
  total > 0 ? Math.min(100, Math.max(0, (time / total) * 100)) : 0;
