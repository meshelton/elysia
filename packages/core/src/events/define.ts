/**
 * Versioned event definitions.
 *
 * Stored events never change. When an event's shape changes, its definition
 * gets a new version and an upcaster from the previous one, and old events
 * are upgraded as they are read.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Who or what caused an event. */
export const Cause = Schema.Union([
  Schema.TaggedStruct("User", { userId: Schema.String }),
  Schema.TaggedStruct("DetectorRun", { runId: Schema.String }),
  Schema.TaggedStruct("Workflow", { executionId: Schema.String }),
  Schema.TaggedStruct("System", {}),
]);
export type Cause = typeof Cause.Type;

export const EventMeta = Schema.Struct({
  /** The version of the event's schema it was written with. */
  schemaVersion: Schema.Int,
  cause: Cause,
  /**
   * Set when the command that produced the event carried one. A stream
   * ignores a key it has already seen, so a retry never double-counts.
   */
  idempotencyKey: Schema.optionalKey(Schema.String),
});
export type EventMeta = typeof EventMeta.Type;

/** An event as it sits in the log: payload not yet decoded. */
export interface StoredEvent {
  /** Position in the whole log. Projections remember the last one they applied. */
  readonly globalSeq: number;
  readonly streamId: string;
  /** Position within the stream, starting at 1. */
  readonly version: number;
  readonly type: string;
  readonly payload: unknown;
  readonly meta: EventMeta;
  /** Server time the event was recorded, ISO 8601. */
  readonly at: string;
}

/** An event about to be appended. The store adds positions and the time. */
export interface NewEvent {
  readonly type: string;
  readonly payload: unknown;
  readonly meta: EventMeta;
}

export interface EventDefinition<Type extends string = string, Payload = any> {
  readonly type: Type;
  /** The current schema version, starting at 1. */
  readonly version: number;
  /** The current payload schema. The payload is plain JSON. */
  readonly schema: Schema.Codec<Payload, any>;
  /** `upcast[n]` turns a version `n` payload into a version `n + 1` payload. */
  readonly upcast: Readonly<Record<number, (payload: any) => unknown>>;
}

/**
 * Define an event.
 *
 * @example
 * // Version 2 renamed `name` to `title`.
 * const SessionRenamed = defineEvent("SessionRenamed", {
 *   version: 2,
 *   schema: Schema.Struct({ title: Schema.String }),
 *   upcast: { 1: (old: { name: string }) => ({ title: old.name }) },
 * });
 */
export const defineEvent = <const Type extends string, Payload>(
  type: Type,
  options: {
    readonly version?: number;
    readonly schema: Schema.Codec<Payload, any>;
    readonly upcast?: Readonly<Record<number, (payload: any) => unknown>>;
  },
): EventDefinition<Type, Payload> => {
  const version = options.version ?? 1;
  const upcast = options.upcast ?? {};
  for (let from = 1; from < version; from++) {
    if (!upcast[from]) throw new Error(`event ${type} is at version ${version} but has no upcaster from ${from}`);
  }
  return { type, version, schema: options.schema, upcast };
};

/** A decoded event: the stored envelope with a typed, current-version payload. */
export type DecodedEvent<D extends EventDefinition = EventDefinition> = D extends EventDefinition<infer Type, infer Payload>
  ? Omit<StoredEvent, "type" | "payload"> & { readonly type: Type; readonly payload: Payload }
  : never;

/** The event is of a type the registry does not know, or its payload does not fit its schema. */
export class EventDecodeError extends Schema.TaggedError<EventDecodeError>()("EventDecodeError", {
  type: Schema.String,
  streamId: Schema.String,
  message: Schema.String,
}) {}

export interface EventRegistry<D extends EventDefinition = EventDefinition> {
  readonly definitions: ReadonlyMap<string, D>;
  /** Check a payload against its definition and wrap it for appending. */
  readonly make: <Def extends D>(
    definition: Def,
    payload: Def extends EventDefinition<any, infer Payload> ? Payload : never,
    meta: { readonly cause: Cause; readonly idempotencyKey?: string },
  ) => NewEvent;
  /** Upgrade a stored event to its current version and decode its payload. */
  readonly decode: (event: StoredEvent) => Effect.Effect<DecodedEvent<D>, EventDecodeError>;
}

export const makeRegistry = <const Definitions extends ReadonlyArray<EventDefinition>>(
  definitions: Definitions,
): EventRegistry<Definitions[number]> => {
  const byType = new Map<string, Definitions[number]>();
  for (const definition of definitions) {
    if (byType.has(definition.type)) throw new Error(`event ${definition.type} is defined twice`);
    byType.set(definition.type, definition);
  }
  return {
    definitions: byType,
    make: (definition, payload, meta) => ({
      type: definition.type,
      // Encoding validates the payload and yields the JSON form that is stored.
      payload: Schema.encodeSync(definition.schema)(payload),
      meta: {
        schemaVersion: definition.version,
        cause: meta.cause,
        ...(meta.idempotencyKey === undefined ? {} : { idempotencyKey: meta.idempotencyKey }),
      },
    }),
    decode: (event) => {
      const fail = (message: string) =>
        Effect.fail(new EventDecodeError({ type: event.type, streamId: event.streamId, message }));
      const definition = byType.get(event.type);
      if (!definition) return fail("unknown event type");
      if (event.meta.schemaVersion > definition.version) {
        return fail(`written with schema version ${event.meta.schemaVersion}, newer than ${definition.version}`);
      }
      let payload = event.payload;
      try {
        for (let version = event.meta.schemaVersion; version < definition.version; version++) {
          payload = definition.upcast[version]!(payload);
        }
      } catch (error) {
        // An upcaster met an old payload it did not expect. That is a failure
        // to decode this event, not a crash of whoever is reading the log.
        return fail(`upcasting failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return Schema.decodeUnknownEffect(definition.schema)(payload).pipe(
        Effect.map((decoded) => ({ ...event, payload: decoded }) as DecodedEvent<Definitions[number]>),
        Effect.catch((error) => fail(String(error))),
      );
    },
  };
};
