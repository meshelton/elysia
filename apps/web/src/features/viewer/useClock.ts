import { useEffect, useReducer } from "react";
import type { SessionClock } from "./clock.ts";

/** Re-render the calling component whenever the clock changes (time, play state, rate). */
export const useClock = (clock: SessionClock): void => {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => clock.subscribe(bump), [clock]);
};
