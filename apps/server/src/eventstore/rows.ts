/**
 * The plain data steps of the Postgres event store: what goes into a query
 * and how a row becomes a `StoredEvent`. No database here, so these are easy
 * to test on their own.
 */
import type { EventMeta, NewEvent, StoredEvent } from "@smash-clips/core";

/** A row of `events` as the store's queries select it (see `eventColumns`). */
export interface EventRow {
  /** bigint, which the driver returns as text. */
  readonly seq: string | number;
  readonly stream: string;
  readonly version: number;
  readonly type: string;
  readonly payload: unknown;
  readonly meta: unknown;
  /** Already formatted as ISO 8601 UTC by the query. */
  readonly at: string;
}

export const toStoredEvent = (row: EventRow): StoredEvent => ({
  // Safe as a number up to 2^53, far more events than this log will ever hold.
  globalSeq: Number(row.seq),
  streamId: row.stream,
  version: row.version,
  type: row.type,
  payload: row.payload,
  meta: row.meta as EventMeta,
  at: row.at,
});

/** The idempotency keys an append carries, each once. */
export const idempotencyKeys = (events: ReadonlyArray<NewEvent>): ReadonlyArray<string> => [
  ...new Set(events.flatMap((event) => (event.meta.idempotencyKey === undefined ? [] : [event.meta.idempotencyKey]))),
];

/**
 * The events of one append as a single JSON array, which the insert unpacks
 * in SQL. One parameter whatever the batch size, and no reliance on how the
 * driver would encode arrays or objects.
 */
export const encodeEvents = (events: ReadonlyArray<NewEvent>): string =>
  JSON.stringify(
    events.map((event) => ({
      type: event.type,
      // JSON.stringify drops a key whose value is undefined; the column is
      // not null, so store an absent payload as JSON null.
      payload: event.payload ?? null,
      meta: event.meta,
    })),
  );

/** `readAll`'s limit as something safe to hand to SQL's LIMIT. */
export const clampLimit = (limit: number): number => (Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0);
