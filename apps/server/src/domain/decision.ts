/**
 * The vocabulary shared by the session, clip and player logic.
 *
 * Each of them is two plain functions with no Effect and no I/O:
 *
 * - `evolve(state, event)` folds a stream's events into the little state
 *   needed to judge the next command.
 * - `decide(state, command)` returns the events to record, or says why not.
 *
 * Everything that needs the outside world (reading the stream, the clock, new
 * ids, appending) lives in `execute.ts`.
 */
import { coreEvents, timestamp, type Cause, type CoreEvent, type EventDefinition, type NewEvent, type Timestamp } from "@smash-clips/core";

/**
 * What the logic looks at in an event: its type and payload. The envelope
 * (positions, time, meta) is left out so `evolve` can also be fed events that
 * have been decided but not stored yet.
 */
export type Fact = CoreEvent extends infer E ? (E extends CoreEvent ? Pick<E, "type" | "payload"> : never) : never;

/** An event `decide` wants recorded. It becomes a `NewEvent` once checked against its schema. */
export interface Draft {
  readonly definition: EventDefinition;
  readonly payload: unknown;
}

export type Decision =
  /** Record these events. An empty list means "nothing to do", which is a success. */
  | { readonly _tag: "Accepted"; readonly events: ReadonlyArray<Draft> }
  /** The command makes no sense in the current state. */
  | { readonly _tag: "Rejected"; readonly reason: string }
  /** The stream has no events, or the thing was deleted. */
  | { readonly _tag: "NotFound" };

/** A draft whose payload is checked by the compiler against the event's definition. */
export const draft = <Payload>(definition: EventDefinition<string, Payload>, payload: Payload): Draft => ({
  definition,
  payload,
});

export const accept = (...events: ReadonlyArray<Draft>): Decision => ({ _tag: "Accepted", events });
export const nothingToDo: Decision = { _tag: "Accepted", events: [] };
export const reject = (reason: string): Decision => ({ _tag: "Rejected", reason });
export const notFound: Decision = { _tag: "NotFound" };

/** The logic for one kind of stream. */
export interface Logic<State, Command> {
  readonly initial: State;
  readonly evolve: (state: State, event: Fact) => State;
  readonly decide: (state: State, command: Command) => Decision;
}

export const fold = <State, Command>(logic: Logic<State, Command>, events: ReadonlyArray<Fact>): State =>
  events.reduce(logic.evolve, logic.initial);

/** A draft as the fact it will be once stored. */
export const draftToFact = (d: Draft): Fact => ({ type: d.definition.type, payload: d.payload }) as Fact;

/**
 * A date as a stored timestamp, or undefined when it cannot be one: an
 * invalid `Date`, or a year outside 0000-9999. Callers arrive with dates
 * parsed from requests, so a bad one is a rejection, not a crash.
 */
export const toTimestamp = (date: Date): Timestamp | undefined => {
  try {
    return timestamp(date);
  } catch {
    return undefined;
  }
};

/**
 * Check each draft against its event schema and stamp it with who asked and
 * the idempotency key. A payload that does not fit (a title over 100
 * characters, a negative time) comes back as a reason, so the caller can
 * reject the command instead of crashing.
 */
/** Why a payload's text cannot be stored, or undefined when it can. Looks at every string in it, keys included. */
export const unstorableText = (payload: unknown): string | undefined => {
  if (typeof payload === "string") {
    if (payload.includes("\0")) return "text may not contain the NUL character";
    if (!payload.isWellFormed()) return "text contains half of a character pair (a lone surrogate)";
    return undefined;
  }
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = unstorableText(item);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof payload === "object" && payload !== null) {
    for (const [key, value] of Object.entries(payload)) {
      const found = unstorableText(key) ?? unstorableText(value);
      if (found !== undefined) return found;
    }
  }
  return undefined;
};

export const toNewEvents = (
  drafts: ReadonlyArray<Draft>,
  meta: { readonly cause: Cause; readonly idempotencyKey?: string | undefined },
): { readonly ok: true; readonly events: ReadonlyArray<NewEvent> } | { readonly ok: false; readonly reason: string } => {
  const events: NewEvent[] = [];
  for (const d of drafts) {
    // Postgres cannot store these in JSON. Refuse them here as the caller's
    // mistake, rather than let the append fail as if the database were down.
    const unstorable = unstorableText(d.payload);
    if (unstorable !== undefined) return { ok: false, reason: `${d.definition.type} is not valid: ${unstorable}` };
    try {
      events.push(
        coreEvents.make(d.definition as never, d.payload as never, {
          cause: meta.cause,
          ...(meta.idempotencyKey === undefined ? {} : { idempotencyKey: meta.idempotencyKey }),
        }),
      );
    } catch (error) {
      return { ok: false, reason: `${d.definition.type} is not valid: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  return { ok: true, events };
};
