/**
 * One match's stream, as far as the core understands it: which detector run
 * says the match started and ended when, which runs were replaced, and what
 * a person corrected.
 *
 * A match can be found by several runs (the live pass, then an offline
 * pass). Each run's reading is kept apart; the newest run that has not been
 * superseded is the one shown, with a person's corrections on top. A match
 * started by hand has one "run", `MANUAL_RUN`.
 *
 * The state is plain JSON, so a projection can store it in a column.
 */
import type { Id } from "./ids.ts";

/** The run a match started by hand belongs to: its events carry no run id. */
export const MANUAL_RUN = "manual";

export interface MatchRun {
  readonly runId: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly mode?: string;
}

/** The fields of `MatchCorrected` the core knows. A later correction of a field wins. */
export interface CoreCorrections {
  readonly deleted?: boolean;
  readonly mode?: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
}

export interface MatchRunsState {
  readonly matchId?: Id;
  readonly sessionId?: Id;
  readonly runs: Readonly<Record<string, MatchRun>>;
  /** Run ids in the order they first wrote to the stream. */
  readonly order: ReadonlyArray<string>;
  /** Runs a later run replaced. Their events are dropped, including any that arrive late. */
  readonly superseded: ReadonlyArray<string>;
  readonly corrections: CoreCorrections;
}

export const initialMatchRuns: MatchRunsState = { runs: {}, order: [], superseded: [], corrections: {} };

const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** The core's fields of a correction, merged over the corrections so far. Anything else is the module's. */
export const correctCore = (corrections: CoreCorrections, fields: Readonly<Record<string, unknown>>): CoreCorrections => ({
  ...corrections,
  ...(typeof fields["deleted"] === "boolean" ? { deleted: fields["deleted"] } : {}),
  ...(typeof fields["mode"] === "string" ? { mode: fields["mode"] } : {}),
  ...(isTime(fields["startedAt"]) ? { startedAt: fields["startedAt"] } : {}),
  ...(isTime(fields["endedAt"]) ? { endedAt: fields["endedAt"] } : {}),
});

const inRun = (state: MatchRunsState, runId: string | undefined, change: (run: MatchRun) => MatchRun): MatchRunsState => {
  const id = runId ?? MANUAL_RUN;
  if (state.superseded.includes(id)) return state;
  const run = state.runs[id];
  return {
    ...state,
    runs: { ...state.runs, [id]: change(run ?? { runId: id }) },
    order: run === undefined ? [...state.order, id] : state.order,
  };
};

/** Apply one event of a match's stream. Events the core does not know change nothing. */
export const evolveMatchRuns = (
  state: MatchRunsState,
  event: { readonly type: string; readonly payload: unknown },
): MatchRunsState => {
  const payload = event.payload as any;
  switch (event.type) {
    case "MatchStarted":
      return inRun({ ...state, matchId: payload.matchId, sessionId: payload.sessionId }, payload.runId, (run) =>
        // A run starts a match once.
        run.startedAt !== undefined
          ? run
          : { ...run, startedAt: payload.startedAt, ...(payload.mode === undefined ? {} : { mode: payload.mode }) },
      );
    case "MatchEnded":
      return inRun(state, payload.runId, (run) => (run.endedAt !== undefined ? run : { ...run, endedAt: payload.endedAt }));
    case "MatchCorrected":
      return { ...state, corrections: correctCore(state.corrections, payload.fields ?? {}) };
    case "DetectionRunSuperseded": {
      const { [payload.runId as string]: _dropped, ...runs } = state.runs;
      return {
        ...state,
        runs,
        order: state.order.filter((id) => id !== payload.runId),
        superseded: state.superseded.includes(payload.runId) ? state.superseded : [...state.superseded, payload.runId],
      };
    }
    default:
      return state;
  }
};

/**
 * The run whose reading counts: the newest that has not been superseded and
 * has started the match. Undefined when none has.
 */
export const currentMatchRun = <Run extends { readonly startedAt?: number }>(state: {
  readonly runs: Readonly<Record<string, Run>>;
  readonly order: ReadonlyArray<string>;
}): Run | undefined => {
  for (let index = state.order.length - 1; index >= 0; index--) {
    const run = state.runs[state.order[index]!];
    if (run?.startedAt !== undefined) return run;
  }
  return undefined;
};

/** Start and end as shown: the run's, with a person's corrections on top. An end at or before the start is dropped. */
export const correctedTimes = (
  run: { readonly startedAt?: number; readonly endedAt?: number },
  corrections: CoreCorrections,
): { readonly startedAt: number; readonly endedAt?: number } => {
  const startedAt = corrections.startedAt ?? run.startedAt ?? 0;
  const endedAt = corrections.endedAt ?? run.endedAt;
  return { startedAt, ...(endedAt !== undefined && endedAt > startedAt ? { endedAt } : {}) };
};

/**
 * The match as the generic lists show it, or undefined when there is nothing
 * to show: no run that still counts found it, or a person said it is not a
 * match.
 */
export const matchSummary = (
  state: MatchRunsState,
):
  | { readonly matchId: Id; readonly sessionId: Id; readonly startedAt: number; readonly endedAt?: number; readonly mode?: string }
  | undefined => {
  const run = currentMatchRun(state);
  if (run === undefined || state.matchId === undefined || state.sessionId === undefined) return undefined;
  if (state.corrections.deleted === true) return undefined;
  const mode = state.corrections.mode ?? run.mode;
  return {
    matchId: state.matchId,
    sessionId: state.sessionId,
    ...correctedTimes(run, state.corrections),
    ...(mode === undefined ? {} : { mode }),
  };
};
