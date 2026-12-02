/**
 * Runs one command against the event store: load the stream, fold it, decide,
 * append at the version that was read.
 *
 * This is the "direct" wrapping of the domain logic. Nothing here stops two
 * callers from working on the same stream at once, so the append's version
 * check is what keeps them apart: the loser reloads and decides again on the
 * new state. (In production a cluster entity handles one message at a time
 * per id, and conflicts should not happen at all.)
 */
import { coreEvents, streamId, type Id } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import { NotFound, Rejected, type CommandContext } from "../services/Commands.ts";
import { EventStoreError, type EventStoreShape } from "../services/EventStore.ts";
import { draftToFact, fold, toNewEvents, type Fact, type Logic } from "./decision.ts";

/**
 * How many times a command is decided before giving up. Each further attempt
 * means another writer got in first, so on one stream this is far more than
 * should ever be needed.
 */
export const MAX_ATTEMPTS = 8;

/** A module's events are named `<module id>/<name>`; the core's never have a slash. */
const isCoreEvent = (event: { readonly type: string }): boolean => !event.type.includes("/");

/** The kinds of stream that have logic here. Also the `kind` a `NotFound` carries. */
export type StreamKindWithLogic = "session" | "clip" | "player" | "match";

/**
 * Run `command` on the stream `<kind>/<id>`.
 *
 * Succeeds with the events the command recorded. For a retry (the context's
 * idempotency key is already in the stream) those are the events recorded
 * the first time, and nothing is written.
 */
export const execute = <State, Command>(
  store: EventStoreShape,
  kind: StreamKindWithLogic,
  id: Id,
  logic: Logic<State, Command>,
  command: Command,
  context: CommandContext,
): Effect.Effect<ReadonlyArray<Fact>, NotFound | Rejected | EventStoreError> => {
  const stream = streamId(kind, id);
  const key = context.idempotencyKey;

  const attempt = (number: number): Effect.Effect<ReadonlyArray<Fact>, NotFound | Rejected | EventStoreError> =>
    Effect.gen(function* () {
      const stored = yield* store.readStream(stream);
      // A game module's own events (`smash/KO`) sit on match streams next to
      // the core's. None of the logic here looks at them, so they are passed
      // over; they still count for the stream's version below.
      const events = yield* Effect.forEach(stored.filter(isCoreEvent), (event) => coreEvents.decode(event)).pipe(
        // The log holds something this code cannot read. Not the caller's fault, and not a rejection.
        Effect.mapError((error) => new EventStoreError({ message: `cannot decode ${error.type} in ${stream}: ${error.message}` })),
      );

      // A retry: the command already happened. Answer as the first time,
      // whatever the state has become since.
      if (key !== undefined) {
        const earlier = events.filter((event) => event.meta.idempotencyKey === key);
        if (earlier.length > 0) return earlier as ReadonlyArray<Fact>;
      }

      const decision = logic.decide(fold(logic, events as ReadonlyArray<Fact>), command);
      if (decision._tag === "NotFound") return yield* new NotFound({ kind, id });
      if (decision._tag === "Rejected") return yield* new Rejected({ reason: decision.reason });
      if (decision.events.length === 0) return [];

      const checked = toNewEvents(decision.events, context);
      if (!checked.ok) return yield* new Rejected({ reason: checked.reason });

      const version = stored.at(-1)?.version ?? 0;
      const appended = yield* store.append(stream, version, checked.events).pipe(
        // Someone else appended since the read: `undefined` means "look again".
        Effect.catchTag("VersionConflict", () => Effect.succeed(undefined)),
      );
      // A duplicate here means the same key was written between the read and
      // the append. Looking again finds those events and answers with them.
      if (appended !== undefined && !appended.duplicate) return decision.events.map(draftToFact);

      if (number >= MAX_ATTEMPTS) {
        return yield* new EventStoreError({ message: `${stream} kept changing; gave up after ${MAX_ATTEMPTS} attempts` });
      }
      return yield* attempt(number + 1);
    });

  return attempt(1);
};
