import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SqlClient } from "effect/sql/SqlClient";
import { PlayerDirectory } from "../services/PlayerDirectory.ts";
import { ReadModelError, type ReadModels } from "../services/ReadModels.ts";
import { listPlayers } from "./players.ts";

/**
 * `PlayerDirectory` on the players projection's tables. Needs `ReadModels`
 * only so that the tables exist (it runs the migrations) before this reads.
 */
export const PlayerDirectoryPostgres: Layer.Layer<PlayerDirectory, never, SqlClient | ReadModels> = Layer.effect(
  PlayerDirectory,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    return {
      list: listPlayers(sql).pipe(Effect.mapError((error) => new ReadModelError({ message: error.message }))),
    };
  }),
);
