/**
 * One match's stream, folded: what each detector run saw, and what people
 * corrected. Both sides use it: the rules decide from it, and the read side
 * stores it and shows it (`view.ts`).
 *
 * The state is plain JSON (objects, arrays, strings and numbers only), so
 * the read side can keep it in a column as it is.
 */
import { MANUAL_RUN, correctCore, currentMatchRun, type CoreCorrections, type Id } from "@smash-clips/core";
import type { MeterColour, ResultsPlayer } from "./observations.ts";
import type { NameMatch } from "./events.ts";

export { MANUAL_RUN };

export interface PortState {
  readonly port: number;
  readonly colour?: MeterColour;
  readonly name?: string;
  readonly playerId?: Id;
  readonly nameMatch?: NameMatch;
  readonly character?: string;
  /** The stocks the port started with. */
  readonly stocks?: number;
}

export interface KoState {
  readonly at: number;
  readonly port: number;
  readonly stocksLeft?: number;
  readonly percent?: number;
  readonly inferred?: boolean;
}

export interface CreditState {
  readonly at: number;
  readonly byPort: number;
  readonly victimPort?: number;
}

export type ResultsPlayerState = ResultsPlayer & { readonly playerId?: Id; readonly nameMatch?: NameMatch };

export interface ResultsState {
  readonly at: number;
  readonly players: ReadonlyArray<ResultsPlayerState>;
}

/** What one run recorded about the match. */
export interface RunState {
  readonly runId: string;
  /** Set by `MatchStarted`. A run can have read things (the stage, say) before the match counts as started. */
  readonly startedAt?: number;
  readonly mode?: string;
  readonly endedAt?: number;
  /** By port number. JSON object keys are strings. */
  readonly ports: Readonly<Record<string, PortState>>;
  readonly stage?: string;
  /** In order of recording, not of time. */
  readonly kos: ReadonlyArray<KoState>;
  readonly credits: ReadonlyArray<CreditState>;
  /** The latest reading of the results screen. */
  readonly results?: ResultsState;
}

/** What a person set for one port. Each field wins over anything read. */
export interface PortCorrection {
  /** `null`: nobody we know (a guest), whatever the name was matched to. */
  readonly playerId?: Id | null;
  readonly character?: string;
  readonly team?: string;
  /** True: this port was not in the game (a meter that was misread as one). False puts it back. */
  readonly removed?: boolean;
}

/**
 * A person's corrections: the core's fields (`deleted`, `mode`, `startedAt`,
 * `endedAt`) and this module's, which `MatchCorrected.fields` carries as
 * `smash/stage`, `smash/ports` and `smash/places`.
 */
export interface Corrections extends CoreCorrections {
  readonly stage?: string;
  /** By port number. A port nobody read can be added here. */
  readonly ports: Readonly<Record<string, PortCorrection>>;
  /** Places by port number (1 is the winner), or `null` for "nobody knows who won". */
  readonly places?: Readonly<Record<string, number>> | null;
}

export interface SmashMatchState {
  readonly matchId?: Id;
  readonly sessionId?: Id;
  readonly runs: Readonly<Record<string, RunState>>;
  /** Run ids in the order they first wrote to the stream. */
  readonly order: ReadonlyArray<string>;
  /** Runs a later run replaced. Their events are dropped, including any that arrive late. */
  readonly superseded: ReadonlyArray<string>;
  readonly corrections: Corrections;
  /** True once a person has corrected anything. */
  readonly corrected: boolean;
}

export const initialState: SmashMatchState = {
  runs: {},
  order: [],
  superseded: [],
  corrections: { ports: {} },
  corrected: false,
};

const emptyRun = (runId: string): RunState => ({ runId, ports: {}, kos: [], credits: [] });

/** Change one run's part of the state. A superseded run is left dropped. */
const inRun = (state: SmashMatchState, runId: string | undefined, change: (run: RunState) => RunState): SmashMatchState => {
  const id = runId ?? MANUAL_RUN;
  if (state.superseded.includes(id)) return state;
  const run = state.runs[id];
  return {
    ...state,
    runs: { ...state.runs, [id]: change(run ?? emptyRun(id)) },
    order: run === undefined ? [...state.order, id] : state.order,
  };
};

/** Drop `undefined` values, so the state stays the JSON it will be stored as. */
const defined = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, each]) => each !== undefined)) as T;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPort = (key: string): boolean => /^[1-8]$/.test(key);
const isPlace = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 8;

/** The fields of a `MatchCorrected` this module understands, merged over the corrections so far. */
const correct = (corrections: Corrections, fields: Record<string, unknown>): Corrections => {
  let next: Corrections = { ...corrections, ...correctCore(corrections, fields) };
  if (typeof fields["smash/stage"] === "string") next = { ...next, stage: fields["smash/stage"] };
  const ports = fields["smash/ports"];
  if (isRecord(ports)) {
    const merged: Record<string, PortCorrection> = { ...next.ports };
    for (const [port, value] of Object.entries(ports)) {
      if (!isRecord(value) || !isPort(port)) continue;
      merged[port] = defined({
        ...merged[port],
        ...(typeof value["playerId"] === "string" ? { playerId: value["playerId"] as Id } : {}),
        ...(value["playerId"] === null ? { playerId: null } : {}),
        ...(typeof value["character"] === "string" ? { character: value["character"] } : {}),
        ...(typeof value["team"] === "string" ? { team: value["team"] } : {}),
        ...(typeof value["removed"] === "boolean" ? { removed: value["removed"] } : {}),
      });
    }
    next = { ...next, ports: merged };
  }
  const places = fields["smash/places"];
  if (places === null) next = { ...next, places: null };
  else if (isRecord(places)) {
    // Placements are replaced whole: half of an old set and half of a new one would name two winners.
    next = {
      ...next,
      places: Object.fromEntries(Object.entries(places).filter((entry): entry is [string, number] => isPort(entry[0]) && isPlace(entry[1]))),
    };
  }
  return next;
};

/**
 * Apply one event of a match's stream. Events of other kinds, and events of
 * a run that has been superseded, change nothing.
 */
export const evolve = (state: SmashMatchState, event: { readonly type: string; readonly payload: unknown }): SmashMatchState => {
  const payload = event.payload as any;
  switch (event.type) {
    case "MatchStarted":
      return inRun({ ...state, matchId: payload.matchId, sessionId: payload.sessionId }, payload.runId, (run) =>
        // A run starts a match once; a second start from the same run is ignored.
        run.startedAt !== undefined
          ? run
          : defined({ ...run, startedAt: payload.startedAt as number, mode: payload.mode as string | undefined }),
      );
    case "MatchEnded":
      return inRun(state, payload.runId, (run) =>
        run.endedAt !== undefined ? run : { ...run, endedAt: payload.endedAt as number },
      );
    case "MatchCorrected":
      return { ...state, corrections: correct(state.corrections, payload.fields ?? {}), corrected: true };
    case "DetectionRunSuperseded": {
      const { [payload.runId as string]: _dropped, ...runs } = state.runs;
      return {
        ...state,
        runs,
        order: state.order.filter((id) => id !== payload.runId),
        superseded: state.superseded.includes(payload.runId) ? state.superseded : [...state.superseded, payload.runId],
      };
    }
    case "smash/PortRead":
      return inRun(state, payload.runId, (run) => {
        const { runId: _runId, ...read } = payload as PortState & { runId: string };
        // Later readings only add what was not known; a name may be replaced by one that names a player.
        const before = run.ports[String(read.port)];
        const named =
          read.playerId !== undefined && before?.playerId === undefined
            ? { name: read.name, playerId: read.playerId, nameMatch: read.nameMatch }
            : {};
        const merged = defined({ ...read, ...before, ...named });
        return { ...run, ports: { ...run.ports, [String(read.port)]: merged as PortState } };
      });
    case "smash/StageRead":
      return inRun(state, payload.runId, (run) => (run.stage !== undefined ? run : { ...run, stage: payload.stage as string }));
    case "smash/KO":
      return inRun(state, payload.runId, (run) => {
        const { runId: _runId, ...ko } = payload as KoState & { runId: string };
        return { ...run, kos: [...run.kos, ko] };
      });
    case "smash/KOCredited":
      return inRun(state, payload.runId, (run) => {
        const { runId: _runId, ...credit } = payload as CreditState & { runId: string };
        return { ...run, credits: [...run.credits, credit] };
      });
    case "smash/ResultsRead":
      return inRun(state, payload.runId, (run) => ({
        ...run,
        results: { at: payload.at as number, players: payload.players as ReadonlyArray<ResultsPlayerState> },
      }));
    default:
      return state;
  }
};

export const fold = (events: ReadonlyArray<{ readonly type: string; readonly payload: unknown }>): SmashMatchState =>
  events.reduce(evolve, initialState);

/**
 * The run whose reading of the match counts: the newest that has not been
 * superseded and has started the match. Undefined when no run has: the
 * match was only found by runs since replaced, or has not started yet.
 */
export const currentRun = (state: SmashMatchState): RunState | undefined => currentMatchRun(state);

/** How many stocks a port has been seen to lose. */
export const fallsOf = (run: RunState, port: number): number => run.kos.filter((ko) => ko.port === port).length;

/** The last moment the run recorded anything happening in the game. */
export const lastSeenAt = (run: RunState): number =>
  Math.max(run.startedAt ?? 0, ...run.kos.map((ko) => ko.at), ...run.credits.map((credit) => credit.at));
