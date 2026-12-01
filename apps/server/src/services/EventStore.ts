/**
 * The event log: one append-only sequence of events, grouped into streams.
 *
 * - Each stream is written by one entity, and `append` checks the stream's
 *   version, so two writers can never both append.
 * - `globalSeq` grows in commit order with no gaps a reader could miss:
 *   reading "everything after N" never skips an event that commits later.
 * - Events are never updated or deleted.
 */
import type { NewEvent, StoredEvent } from "@smash-clips/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

/** The stream was not at the version the writer expected: someone else appended first. */
export class VersionConflict extends Schema.TaggedError<VersionConflict>()("VersionConflict", {
  streamId: Schema.String,
  expectedVersion: Schema.Int,
  actualVersion: Schema.Int,
}) {}

/** The store itself failed (connection lost, and so on). Safe to retry. */
export class EventStoreError extends Schema.TaggedError<EventStoreError>()("EventStoreError", {
  message: Schema.String,
}) {}

export interface AppendResult {
  /** The events as stored, with their positions. Empty when `duplicate` is true. */
  readonly events: ReadonlyArray<StoredEvent>;
  /**
   * True when one of the events carried an idempotency key this stream has
   * already recorded. Nothing was written, and that is a success: the caller
   * retried something that already happened.
   */
  readonly duplicate: boolean;
}

export interface EventStoreShape {
  /**
   * Append events to a stream, all or nothing.
   *
   * `expectedVersion` is the stream's version as the writer last saw it
   * (0 for a new stream). If the stream has moved on, fails with
   * `VersionConflict` and writes nothing. The duplicate check comes first: a
   * retried command is reported as a duplicate, not as a conflict.
   */
  readonly append: (
    streamId: string,
    expectedVersion: number,
    events: ReadonlyArray<NewEvent>,
  ) => Effect.Effect<AppendResult, VersionConflict | EventStoreError>;

  /** A stream's events in order, optionally only those after `afterVersion`. */
  readonly readStream: (
    streamId: string,
    options?: { readonly afterVersion?: number },
  ) => Effect.Effect<ReadonlyArray<StoredEvent>, EventStoreError>;

  /** Up to `limit` events from the whole log with `globalSeq` greater than `after`, in order. */
  readonly readAll: (options: {
    readonly after: number;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<StoredEvent>, EventStoreError>;

  /** The `globalSeq` of the newest event in the log, or 0 when the log is empty. */
  readonly head: Effect.Effect<number, EventStoreError>;

  /**
   * Emits whenever events may have been appended, by this process or another.
   * A hint to read again, not a delivery: it can fire spuriously, and a
   * reader must also poll, because a notification can be missed.
   */
  readonly appended: Stream.Stream<void>;
}

export class EventStore extends Context.Service<EventStore, EventStoreShape>()("SmashClips.EventStore") {}
