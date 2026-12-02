/**
 * `ReadModels` on Postgres: the tables in `migrations.ts`, kept current by the
 * projection runner.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { MigrationError } from "effect/sql/Migrator";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { EventStore } from "../services/EventStore.ts";
import { ReadModelError, ReadModels, type ReadModelsShape } from "../services/ReadModels.ts";
import { clipsProjection, getClip, listClipsWithStatus, listClips } from "./clips.ts";
import { matchCutsProjection } from "./matchCuts.ts";
import { getMatch, matchesProjection } from "./matches.ts";
import { migrateReadModels } from "./migrations.ts";
import { getPlayerByUser, playersProjection } from "./players.ts";
import type { Projection } from "./Projection.ts";
import { ProjectionRunner, type ProjectionRunnerOptions } from "./runner.ts";
import { getSession, listSessions, listSessionsWithStatus, sessionsProjection } from "./sessions.ts";
import { smashProjection } from "../smash/projection.ts";

/**
 * One projection per kind of stream rather than one for everything, so that
 * each can be rebuilt on its own and a bad event on one kind of stream does
 * not stop the others.
 */
export const readModelProjections: ReadonlyArray<Projection> = [
  sessionsProjection,
  matchesProjection,
  matchCutsProjection,
  clipsProjection,
  playersProjection,
  // Game modules' own projections.
  smashProjection,
];

const readError = <A>(effect: Effect.Effect<A, SqlError>): Effect.Effect<A, ReadModelError> =>
  effect.pipe(Effect.mapError((error) => new ReadModelError({ message: error.message })));

/** The reads, given a runner to ask how far the projections are. */
export const makeReadModels: Effect.Effect<ReadModelsShape, never, SqlClient | ProjectionRunner | EventStore> = Effect.gen(
  function* () {
    const sql = yield* SqlClient;
    const runner = yield* ProjectionRunner;
    const store = yield* EventStore;
    return {
      listSessions: readError(listSessions(sql)),
      getSession: (id) => readError(getSession(sql, id)),
      listSessionsWithStatus: (status) => readError(listSessionsWithStatus(sql, status)),
      getMatch: (id) => readError(getMatch(sql, id)),
      listClips: (sessionId) => readError(listClips(sql, sessionId)),
      getClip: (id) => readError(getClip(sql, id)),
      listClipsWithStatus: (status) => readError(listClipsWithStatus(sql, status)),
      getPlayerByUser: (userId) => readError(getPlayerByUser(sql, userId)),
      caughtUpTo: (globalSeq) => Effect.asVoid(runner.caughtUpTo(globalSeq, "2 seconds")),
      // If the log cannot be read there is nothing to wait for; the read that
      // follows will report the real problem.
      caughtUp: store.head.pipe(
        Effect.flatMap((head) => runner.caughtUpTo(head, "2 seconds")),
        Effect.ignore,
      ),
    };
  },
);

/**
 * Migrates the tables, starts the runner and provides both `ReadModels` and
 * the `ProjectionRunner` itself (for rebuilds and status).
 */
export const readModelsPostgres = (
  options?: Omit<ProjectionRunnerOptions, "projections">,
): Layer.Layer<ReadModels | ProjectionRunner, SqlError | MigrationError, SqlClient | EventStore> =>
  Layer.effect(ReadModels, makeReadModels).pipe(
    Layer.provideMerge(
      Layer.unwrap(
        // The runner reads its checkpoints as it starts, so the tables come first.
        migrateReadModels.pipe(Effect.as(ProjectionRunner.layer({ ...options, projections: readModelProjections }))),
      ),
    ),
  );

export const ReadModelsPostgres: Layer.Layer<ReadModels, SqlError | MigrationError, SqlClient | EventStore> =
  readModelsPostgres();
