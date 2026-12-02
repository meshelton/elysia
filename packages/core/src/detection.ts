/**
 * Detector runs, for any game (DESIGN.md "Ids, detector runs and duplicates").
 *
 * A detector watches a feed and reports observations. A game module's rules
 * (`MatchDetection` in `module.ts`) say which events an observation leads
 * to. This file is everything around those rules that is the same for every
 * game, as plain functions:
 *
 * - **The detection log**, one per session: which run found a match
 *   starting when, and which runs were replaced. It is the fold of the
 *   session's `detection/<session id>` stream.
 * - **Which match an observation belongs to**: the one its run found
 *   starting last before it, by time, so an observation that arrives late is
 *   still filed under its own game.
 * - **Match ids across runs**: a run that finds a start close to one another
 *   run found reuses that match's id, so a person's corrections stay
 *   attached when a better run replaces a worse one.
 * - **Supersession**: one run replaces all the others of its session.
 *
 * The server does the reading and appending (`apps/server/src/detection`);
 * `makeMemoryDetection` does the same in memory, for tests of a module's
 * rules.
 */
import * as Schema from "effect/Schema";
import { DetectionRunSuperseded, MatchDetected } from "./events/match.ts";
import type { Id } from "./ids.ts";
import { observationKey, type EventDraft, type MatchDetection, type Observation } from "./module.ts";

/** A match one run found: `MatchDetected`, as kept in the log. */
export interface DetectedStart {
  readonly matchId: Id;
  readonly runId: string;
  readonly feedId: Id;
  /** Where the run first saw the match, in seconds on the session's timeline. */
  readonly startedAt: number;
}

export interface DetectionLog {
  readonly detected: ReadonlyArray<DetectedStart>;
  /** Runs that were replaced. Nothing more is accepted from them. */
  readonly superseded: ReadonlyArray<string>;
}

export const emptyDetectionLog: DetectionLog = { detected: [], superseded: [] };

/** Apply one event of a session's detection stream. */
export const evolveDetectionLog = (
  log: DetectionLog,
  event: { readonly type: string; readonly payload: unknown },
): DetectionLog => {
  const payload = event.payload as any;
  if (event.type === MatchDetected.type) {
    const { matchId, runId, feedId, startedAt } = payload as DetectedStart;
    return { ...log, detected: [...log.detected, { matchId, runId, feedId, startedAt }] };
  }
  if (event.type === DetectionRunSuperseded.type) {
    return log.superseded.includes(payload.runId) ? log : { ...log, superseded: [...log.superseded, payload.runId] };
  }
  return log;
};

/**
 * The matches a run has found on a feed, around a moment: all their starts,
 * the one that started last at or before the moment, and the first after it.
 */
export const around = (
  log: DetectionLog,
  runId: string,
  feedId: Id,
  at: number,
): { readonly starts: ReadonlyArray<number>; readonly current?: DetectedStart; readonly next?: DetectedStart } => {
  const own = log.detected
    .filter((each) => each.runId === runId && each.feedId === feedId)
    .sort((a, b) => a.startedAt - b.startedAt);
  let current: DetectedStart | undefined;
  let next: DetectedStart | undefined;
  for (const each of own) {
    if (each.startedAt <= at) current = each;
    else if (next === undefined) next = each;
  }
  return {
    starts: own.map((each) => each.startedAt),
    ...(current === undefined ? {} : { current }),
    ...(next === undefined ? {} : { next }),
  };
};

/**
 * The id for a match a run has just found. If another run (replaced or not)
 * found a match starting within `toleranceSeconds` of this one, it is the
 * same match and keeps its id; the nearest wins. A run never gives one id to
 * two of its own matches.
 */
export const matchIdFor = (
  log: DetectionLog,
  runId: string,
  startedAt: number,
  toleranceSeconds: number,
  makeId: () => Id,
): Id => {
  const taken = new Set<string>(log.detected.filter((each) => each.runId === runId).map((each) => each.matchId));
  let best: DetectedStart | undefined;
  for (const each of log.detected) {
    if (each.runId === runId || taken.has(each.matchId)) continue;
    const distance = Math.abs(each.startedAt - startedAt);
    if (distance > toleranceSeconds) continue;
    if (best === undefined || distance < Math.abs(best.startedAt - startedAt)) best = each;
  }
  return best?.matchId ?? makeId();
};

/** What to append for one observation or one supersession: first to the detection stream, then to each match. */
export interface DetectionPlan {
  readonly detection: ReadonlyArray<EventDraft>;
  readonly matches: ReadonlyArray<{ readonly matchId: Id; readonly events: ReadonlyArray<EventDraft> }>;
}

const nothing: DetectionPlan = { detection: [], matches: [] };

export const isEmptyPlan = (plan: DetectionPlan): boolean => plan.detection.length === 0 && plan.matches.length === 0;

/** An observation the rules can be given: a real moment at or after the session's start. */
export const usableObservation = (observation: Observation): boolean =>
  Number.isFinite(observation.at) && observation.at >= 0;

/** The matches whose state `planObservation` will ask for. */
export const matchesNeeded = (log: DetectionLog, runId: string, feedId: Id, at: number): ReadonlyArray<Id> => {
  const near = around(log, runId, feedId, at);
  return [near.current, near.next].flatMap((each) => (each === undefined ? [] : [each.matchId]));
};

/**
 * Apply a module's rules to one observation. Nothing is planned for a run
 * that has been superseded.
 */
export const planObservation = <State>(
  detection: MatchDetection<State>,
  input: {
    readonly log: DetectionLog;
    readonly observation: Observation;
    readonly sessionId: Id;
    readonly runId: string;
    readonly feedId: Id;
    readonly knownNames: ReadonlyArray<{ readonly name: string; readonly playerId: Id }>;
    /** The fold of a match's stream (`detection.initial` for one with no events yet). */
    readonly stateOf: (matchId: Id) => State;
    readonly makeId: () => Id;
  },
): DetectionPlan => {
  const { log, observation, runId, feedId } = input;
  if (log.superseded.includes(runId) || !usableObservation(observation)) return nothing;
  const near = around(log, runId, feedId, observation.at);
  const withState = (found: DetectedStart | undefined) =>
    found === undefined ? undefined : { matchId: found.matchId, startedAt: found.startedAt, state: input.stateOf(found.matchId) };
  const emissions = detection.decide({
    observation,
    sessionId: input.sessionId,
    runId,
    feedId,
    starts: near.starts,
    current: withState(near.current),
    next: withState(near.next),
    knownNames: input.knownNames,
  });

  let working = log;
  const forDetection: Array<EventDraft> = [];
  const forMatches = new Map<Id, Array<EventDraft>>();
  const add = (matchId: Id, events: ReadonlyArray<EventDraft>) => {
    if (events.length > 0) forMatches.set(matchId, [...(forMatches.get(matchId) ?? []), ...events]);
  };
  for (const emission of emissions) {
    if (emission._tag === "OnMatch") {
      add(emission.matchId, emission.events);
      continue;
    }
    // The same observation again (a retry, or a re-send after a crash half way): the run has
    // this very start on record already. Its events go to that match, where the idempotency
    // key drops them if they were written and lets them through if they were not.
    const before = working.detected.find(
      (each) => each.runId === runId && each.feedId === feedId && each.startedAt === emission.startedAt,
    );
    if (before !== undefined) {
      add(before.matchId, emission.events(before.matchId));
      continue;
    }
    const matchId = matchIdFor(working, runId, emission.startedAt, detection.sameStartSeconds, input.makeId);
    const found = { matchId, runId, feedId, startedAt: emission.startedAt };
    forDetection.push({ definition: MatchDetected, payload: found });
    working = { ...working, detected: [...working.detected, found] };
    add(matchId, emission.events(matchId));
  }
  return { detection: forDetection, matches: [...forMatches].map(([matchId, events]) => ({ matchId, events })) };
};

/** The runs that `byRunId` replaces: every other run of the session that has not been replaced already. */
export const runsToSupersede = (log: DetectionLog, byRunId: string): ReadonlyArray<string> => [
  ...new Set(
    log.detected.map((each) => each.runId).filter((runId) => runId !== byRunId && !log.superseded.includes(runId)),
  ),
];

/**
 * `byRunId` replaces every other run: one `DetectionRunSuperseded` per
 * replaced run on the detection stream, and one on every match that run
 * found. Empty when there is nothing left to replace, so asking twice is
 * harmless.
 */
export const planSupersession = (log: DetectionLog, byRunId: string): DetectionPlan => {
  if (log.superseded.includes(byRunId)) return nothing;
  const replaced = runsToSupersede(log, byRunId);
  const superseded = (runId: string): EventDraft => ({
    definition: DetectionRunSuperseded,
    payload: { runId, supersededByRunId: byRunId },
  });
  const forMatches = new Map<Id, Array<EventDraft>>();
  for (const runId of replaced) {
    for (const matchId of new Set(log.detected.filter((each) => each.runId === runId).map((each) => each.matchId))) {
      forMatches.set(matchId, [...(forMatches.get(matchId) ?? []), superseded(runId)]);
    }
  }
  return {
    detection: replaced.map(superseded),
    matches: [...forMatches].map(([matchId, events]) => ({ matchId, events })),
  };
};

/** The idempotency key of a supersession. */
export const supersessionKey = (byRunId: string): string => `supersede:${byRunId}`;

/** A batch in the order it is applied: by time; observations of one instant keep the order they came in. */
export const inTimeOrder = (observations: ReadonlyArray<Observation>): ReadonlyArray<Observation> =>
  observations
    .map((observation, index) => ({ observation, index }))
    .sort((a, b) => a.observation.at - b.observation.at || a.index - b.index)
    .map((each) => each.observation);

/** An event as the in-memory detection recorded it. */
export interface MemoryEvent {
  /** `detection`, or the match's id. */
  readonly stream: string;
  readonly type: string;
  readonly payload: unknown;
}

/**
 * A session's detection in memory: the same steps the server takes, with
 * arrays for streams. For tests of a module's rules and for trying a
 * detector's output by hand. Every event is checked against its schema, and
 * an idempotency key a stream has seen is ignored, as in the real log.
 */
export const makeMemoryDetection = <State>(
  detection: MatchDetection<State>,
  options: { readonly sessionId: Id; readonly makeId: () => Id },
) => {
  let log = emptyDetectionLog;
  const states = new Map<Id, State>();
  const keys = new Map<string, Set<string>>();
  const recorded: Array<MemoryEvent> = [];

  const append = (stream: string, key: string, drafts: ReadonlyArray<EventDraft>): ReadonlyArray<MemoryEvent> => {
    const seen = keys.get(stream) ?? new Set<string>();
    if (seen.has(key) || drafts.length === 0) return [];
    keys.set(stream, seen.add(key));
    const events = drafts.map((draft) => ({
      stream,
      type: draft.definition.type,
      // Throws on a payload that does not fit: a rule wrote an event the log would refuse.
      payload: Schema.encodeSync(draft.definition.schema)(draft.payload) as unknown,
    }));
    for (const event of events) {
      if (stream === "detection") log = evolveDetectionLog(log, event);
      else states.set(stream as Id, detection.evolve(states.get(stream as Id) ?? detection.initial, event));
    }
    recorded.push(...events);
    return events;
  };

  const run = (key: string, plan: DetectionPlan): ReadonlyArray<MemoryEvent> => [
    ...append("detection", key, plan.detection),
    ...plan.matches.flatMap((each) => append(each.matchId, key, each.events)),
  ];

  return {
    /** Apply a batch from one run on one feed. Returns the events it led to. */
    observe: (batch: {
      readonly runId: string;
      readonly feedId: Id;
      readonly observations: ReadonlyArray<Observation>;
      readonly knownNames?: ReadonlyArray<{ readonly name: string; readonly playerId: Id }>;
    }): ReadonlyArray<MemoryEvent> =>
      inTimeOrder(batch.observations).flatMap((observation) =>
        run(
          observationKey(batch.runId, batch.feedId, observation, detection.keyPart?.(observation)),
          planObservation(detection, {
            log,
            observation,
            sessionId: options.sessionId,
            runId: batch.runId,
            feedId: batch.feedId,
            knownNames: batch.knownNames ?? [],
            stateOf: (matchId) => states.get(matchId) ?? detection.initial,
            makeId: options.makeId,
          }),
        ),
      ),
    /** `runId` replaces every other run. */
    supersede: (runId: string): ReadonlyArray<MemoryEvent> => run(supersessionKey(runId), planSupersession(log, runId)),
    /** Record an event on a match's stream directly, e.g. a person's correction. */
    record: (matchId: Id, draft: EventDraft): void => {
      append(matchId, `direct:${recorded.length}`, [draft]);
    },
    log: (): DetectionLog => log,
    state: (matchId: Id): State => states.get(matchId) ?? detection.initial,
    /** Every match any run has found, in the order they were first found. */
    matchIds: (): ReadonlyArray<Id> => [...new Set(log.detected.map((each) => each.matchId))],
    events: (): ReadonlyArray<MemoryEvent> => recorded,
  };
};
