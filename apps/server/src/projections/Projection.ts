/**
 * What a projection is: a name, the tables it owns, and one handler per event
 * type it cares about. The runner (`runner.ts`) feeds it the log in order.
 *
 * A projection only ever writes to its own tables, and only from handlers, so
 * it can always be thrown away and rebuilt by replaying the log.
 */
import type { DecodedEvent, EventDecodeError, EventDefinition, EventRegistry, StoredEvent } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

/**
 * A handler met an event it cannot apply, and trying again will not help
 * (for example a stream id that is not `<kind>/<uuid>`).
 */
export class ProjectionHandlerError extends Schema.TaggedError<ProjectionHandlerError>()("ProjectionHandlerError", {
  message: Schema.String,
}) {}

/**
 * Runs inside the runner's transaction: every statement it makes commits or
 * rolls back together with the checkpoint.
 */
export type Handler<Event> = (event: Event) => Effect.Effect<void, SqlError | ProjectionHandlerError, SqlClient>;

export interface Projection {
  /** The key of its checkpoint row. Changing it makes a new, empty projection. */
  readonly name: string;
  /** Every table the handlers write to. A rebuild empties exactly these. */
  readonly tables: ReadonlyArray<string>;
  /** By event type. A type with no handler is skipped without being decoded. */
  readonly handlers: Readonly<Record<string, Handler<any>>>;
  /** Upgrades a stored event to its current schema version and checks its payload. */
  readonly decode: (event: StoredEvent) => Effect.Effect<unknown, EventDecodeError>;
}

/**
 * Define a projection over a registry's events. Each handler gets its event
 * already decoded and typed.
 */
export const defineProjection = <D extends EventDefinition>(
  registry: EventRegistry<D>,
  spec: {
    readonly name: string;
    readonly tables: ReadonlyArray<string>;
    readonly handlers: { readonly [T in D["type"]]?: Handler<Extract<DecodedEvent<D>, { readonly type: T }>> };
  },
): Projection => ({
  name: spec.name,
  tables: spec.tables,
  handlers: spec.handlers as Readonly<Record<string, Handler<any>>>,
  decode: registry.decode,
});
