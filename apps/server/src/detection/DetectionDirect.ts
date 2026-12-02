/**
 * `Detection`, run directly on the event store.
 *
 * Thin by design. What an observation leads to is decided by the module's
 * rules (plain functions in the module) and by `planObservation` in the
 * core; this file reads the streams those need, appends what they return,
 * and looks again when someone else got in first.
 *
 * One observation can touch two kinds of stream:
 *
 * - the session's `detection/<session id>` stream, when a run finds a new
 *   match (so the list of "which run found which match" has one writer);
 * - the streams of the matches themselves.
 *
 * Every event carries the observation's idempotency key (run + feed + time
 * + kind), so sending an observation again changes nothing, and one that
 * was half applied when the process died is finished by sending it again.
 */
import {
  emptyDetectionLog,
  evolveDetectionLog,
  inTimeOrder,
  isEmptyPlan,
  matchesNeeded,
  newId,
  observationKey,
  planObservation,
  planSupersession,
  runsToSupersede,
  streamId,
  supersessionKey,
  usableObservation,
  type Cause,
  type DetectionLog,
  type EventDraft,
  type Id,
  type MatchDetection,
  type Observation,
} from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { toNewEvents } from "../domain/decision.ts";
import { execute, MAX_ATTEMPTS } from "../domain/execute.ts";
import { matchLogic } from "../domain/match.ts";
import { sessionLogic } from "../domain/session.ts";
import { NotFound, Rejected } from "../services/Commands.ts";
import { Detection, type DetectionError, type DetectionShape, type ObserveResult } from "../services/Detection.ts";
import { EventStore, EventStoreError, type EventStoreShape } from "../services/EventStore.ts";
import { Modules, type ModulesShape } from "../services/Modules.ts";
import { PlayerDirectory } from "../services/PlayerDirectory.ts";

/** A stream as last read: its version, and its events folded. */
interface Folded<State> {
  version: number;
  state: State;
}

/** What an append did: written, already there (the key was seen), or beaten by another writer. */
type Appended = "written" | "duplicate" | "conflict";

const makeDetection = (store: EventStoreShape, modules: ModulesShape, players: PlayerDirectory["Service"]): DetectionShape => {
  /** Read a stream and fold it, decoding with every installed module's events. */
  const load = <State>(
    stream: string,
    initial: State,
    evolve: (state: State, event: { readonly type: string; readonly payload: unknown }) => State,
  ): Effect.Effect<Folded<State>, EventStoreError> =>
    Effect.gen(function* () {
      const stored = yield* store.readStream(stream);
      const decoded = yield* Effect.forEach(stored, (event) => modules.registry.decode(event)).pipe(
        Effect.mapError((error) => new EventStoreError({ message: `cannot decode ${error.type} in ${stream}: ${error.message}` })),
      );
      return { version: stored.at(-1)?.version ?? 0, state: decoded.reduce(evolve, initial) };
    });

  const loadLog = (sessionId: Id) => load(streamId("detection", sessionId), emptyDetectionLog, evolveDetectionLog);

  /** Append drafts at the version last read. An event that does not fit its schema fails as `Rejected`. */
  const append = (
    stream: string,
    version: number,
    drafts: ReadonlyArray<EventDraft>,
    meta: { readonly cause: Cause; readonly idempotencyKey: string },
  ): Effect.Effect<Appended, Rejected | EventStoreError> =>
    Effect.gen(function* () {
      const checked = toNewEvents(drafts, meta);
      if (!checked.ok) return yield* new Rejected({ reason: checked.reason });
      const result = yield* store.append(stream, version, checked.events).pipe(
        Effect.catchTag("VersionConflict", () => Effect.succeed(undefined)),
      );
      return result === undefined ? "conflict" : result.duplicate ? "duplicate" : "written";
    });

  /** The session must exist, and be (or become) a night of this module's game. */
  const claimSession = (sessionId: Id, moduleId: string, cause: Cause) =>
    execute(store, "session", sessionId, sessionLogic, { type: "setModule", moduleId }, { cause });

  const observe: DetectionShape["observe"] = (input) =>
    Effect.gen(function* () {
      const { sessionId, feedId, runId } = input;
      const module = modules.get(input.moduleId);
      const detection: MatchDetection | undefined = module.id === input.moduleId ? module.detection : undefined;
      if (detection === undefined) {
        return yield* new Rejected({ reason: `the module "${input.moduleId}" has no rules for observations` });
      }
      const cause: Cause = { _tag: "DetectorRun", runId };
      yield* claimSession(sessionId, module.id, cause);

      // Names are read once per batch. One linked a moment ago may be missed; the pages match names again when they show a game.
      const knownNames = (yield* players.list.pipe(Effect.mapError((error) => new EventStoreError({ message: error.message }))))
        .filter((player) => player.mergedInto === undefined)
        .flatMap((player) =>
          player.onlineNames.filter((each) => each.moduleId === module.id).map((each) => ({ name: each.name, playerId: player.id })),
        );

      let log = yield* loadLog(sessionId);
      const matches = new Map<Id, Folded<unknown>>();
      const matchOf = (matchId: Id) =>
        Effect.gen(function* () {
          const cached = matches.get(matchId);
          if (cached !== undefined) return cached;
          const loaded = yield* load(streamId("match", matchId), detection.initial as unknown, detection.evolve);
          matches.set(matchId, loaded);
          return loaded;
        });
      /** Fold events just written into what is held in memory, instead of reading the stream again. */
      const written = <State>(folded: Folded<State>, drafts: ReadonlyArray<EventDraft>, evolve: (state: State, event: { type: string; payload: unknown }) => State) => {
        folded.version += drafts.length;
        folded.state = drafts.reduce((state, draft) => evolve(state, { type: draft.definition.type, payload: draft.payload }), folded.state);
      };

      const touched = new Set<Id>();
      let events = 0;

      /** Apply one observation. True when it led to events. Starts over when another writer got in first. */
      const applyOne = (observation: Observation, attempt: number): Effect.Effect<boolean, DetectionError> =>
        Effect.gen(function* () {
          if ((log.state as DetectionLog).superseded.includes(runId)) {
            return yield* new Rejected({ reason: `the run "${runId}" was superseded; nothing more is accepted from it` });
          }
          yield* Effect.forEach(matchesNeeded(log.state, runId, feedId, observation.at), matchOf, { discard: true });
          const plan = planObservation(detection, {
            log: log.state,
            observation,
            sessionId,
            runId,
            feedId,
            knownNames,
            stateOf: (matchId) => matches.get(matchId)?.state ?? detection.initial,
            makeId: newId,
          });
          if (isEmptyPlan(plan)) return false;
          const meta = { cause, idempotencyKey: observationKey(runId, feedId, observation, detection.keyPart?.(observation)) };
          const again = () =>
            attempt >= MAX_ATTEMPTS
              ? Effect.fail(new EventStoreError({ message: `detection for session ${sessionId} kept changing; gave up after ${MAX_ATTEMPTS} attempts` }))
              : applyOne(observation, attempt + 1);
          let wrote = false;

          if (plan.detection.length > 0) {
            const outcome = yield* append(streamId("detection", sessionId), log.version, plan.detection, meta);
            if (outcome !== "written") {
              // Someone else wrote to the log, or this observation already did. Look again and decide again.
              log = yield* loadLog(sessionId);
              matches.clear();
              return yield* again();
            }
            written(log, plan.detection, evolveDetectionLog);
            events += plan.detection.length;
            wrote = true;
          }
          for (const each of plan.matches) {
            const folded = yield* matchOf(each.matchId);
            const outcome = yield* append(streamId("match", each.matchId), folded.version, each.events, meta);
            if (outcome === "written") {
              written(folded, each.events, detection.evolve);
              events += each.events.length;
              touched.add(each.matchId);
              wrote = true;
              continue;
            }
            // Either way the stream has moved on from what is held here.
            matches.delete(each.matchId);
            if (outcome === "conflict") return yield* again();
          }
          return wrote;
        });

      const shifted = input.observations.map((observation) => ({ ...observation, at: observation.at + (input.offsetSeconds ?? 0) }));
      let applied = 0;
      let ignored = 0;
      for (const observation of inTimeOrder(shifted)) {
        const led = usableObservation(observation) && (yield* applyOne(observation, 1));
        if (led) applied += 1;
        else ignored += 1;
      }
      return { applied, ignored, events, matchIds: [...touched] } satisfies ObserveResult;
    });

  const supersede: DetectionShape["supersede"] = ({ sessionId, runId }) => {
    const cause: Cause = { _tag: "DetectorRun", runId };
    const meta = { cause, idempotencyKey: supersessionKey(runId) };
    const attemptAt = (attempt: number): Effect.Effect<{ readonly supersededRunIds: ReadonlyArray<string> }, DetectionError> =>
      Effect.gen(function* () {
        const session = yield* store.readStream(streamId("session", sessionId));
        if (session.length === 0) return yield* new NotFound({ kind: "session", id: sessionId });
        const log = yield* loadLog(sessionId);
        const plan = planSupersession(log.state, runId);
        const supersededRunIds = runsToSupersede(log.state, runId);
        if (isEmptyPlan(plan)) return { supersededRunIds: [] };
        // The matches first and the log last. The log is what says "done": if this stops half
        // way, asking again plans the same thing, and the matches already told are skipped by key.
        for (const each of plan.matches) {
          const stream = streamId("match", each.matchId);
          for (let tries = 1; ; tries++) {
            const version = (yield* store.readStream(stream)).at(-1)?.version ?? 0;
            const outcome = yield* append(stream, version, each.events, meta);
            if (outcome !== "conflict") break;
            if (tries >= MAX_ATTEMPTS) return yield* new EventStoreError({ message: `${stream} kept changing; gave up` });
          }
        }
        const outcome = yield* append(streamId("detection", sessionId), log.version, plan.detection, meta);
        if (outcome === "conflict") {
          if (attempt >= MAX_ATTEMPTS) return yield* new EventStoreError({ message: `detection for session ${sessionId} kept changing; gave up` });
          // A match was found while this ran. Plan again, so that it is told as well.
          return yield* attemptAt(attempt + 1);
        }
        return { supersededRunIds };
      });
    return attemptAt(1);
  };

  const correct: DetectionShape["correct"] = (matchId, input) =>
    execute(
      store,
      "match",
      matchId,
      matchLogic,
      { type: "correct", correctedByUserId: input.userId, fields: input.fields },
      {
        cause: { _tag: "User", userId: input.userId },
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
      },
    ).pipe(Effect.asVoid);

  return { observe, supersede, correct };
};

export const DetectionDirect: Layer.Layer<Detection, never, EventStore | Modules | PlayerDirectory> = Layer.effect(
  Detection,
  Effect.gen(function* () {
    return makeDetection(yield* EventStore, yield* Modules, yield* PlayerDirectory);
  }),
);
