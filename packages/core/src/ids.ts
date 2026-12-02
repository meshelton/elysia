/**
 * Ids and stream ids.
 *
 * Every id is a random UUID, never a counter. Things that need an order
 * (matches in a session, events in a stream) are ordered by time or by the
 * log's own position, so something found later never renumbers the rest.
 */
import * as Schema from "effect/Schema";

export const Id = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("Id"));
export type Id = typeof Id.Type;

export const newId = (): Id => Id.make(crypto.randomUUID());

/**
 * The kinds of event stream. Each stream is written by exactly one entity.
 *
 * A `detection` stream has its session's id: it is the record of which
 * detector run found which match in that session (see `events/match.ts`).
 */
export const StreamKind = Schema.Literals(["session", "match", "player", "clip", "detection"]);
export type StreamKind = typeof StreamKind.Type;

/** `<kind>/<uuid>`, e.g. `session/0193f1a0-…`. */
export type StreamId = `${StreamKind}/${string}`;

export const streamId = (kind: StreamKind, id: Id): StreamId => `${kind}/${id}`;

/** The kind and id of a stream id, or undefined when it is not one. */
export const parseStreamId = (value: string): { kind: StreamKind; id: Id } | undefined => {
  const slash = value.indexOf("/");
  const kind = value.slice(0, slash);
  const id = value.slice(slash + 1);
  if (!Schema.is(StreamKind)(kind) || !Schema.is(Id)(id)) return undefined;
  return { kind, id };
};
