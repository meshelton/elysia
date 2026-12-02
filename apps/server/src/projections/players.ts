/**
 * Players and the in-game names that map to them.
 *
 * A merged player keeps its row, pointing at the player that replaced it, so
 * that a name linked to it later still lands on the right player.
 */
import { coreEvents, type Id, type KnownPlayer } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { PlayerRecord } from "../services/ReadModels.ts";
import { entityId } from "./entityId.ts";
import { defineProjection } from "./Projection.ts";

/** The player that stands for `playerId` today: itself, or the one it was merged into. */
const standsFor = (sql: SqlClient, playerId: string) =>
  sql<{ merged_into: string | null }>`select merged_into from read_players where id = ${playerId}`.pipe(
    Effect.map((rows) => rows[0]?.merged_into ?? playerId),
  );

export const playersProjection = defineProjection(coreEvents, {
  name: "players",
  tables: ["read_players", "read_player_online_names"],
  handlers: {
    PlayerRegistered: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const { playerId, displayName, userId } = event.payload;
        yield* sql`
          insert into read_players (id, display_name, user_id, seq)
          values (${playerId}, ${displayName}, ${userId ?? null}, ${event.globalSeq})
          on conflict (id) do nothing`;
      }),

    OnlineNameLinked: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const playerId = yield* standsFor(sql, yield* entityId(event, "player"));
        const { name, moduleId } = event.payload;
        // "Now maps to this player": the newest link wins the name.
        yield* sql`
          insert into read_player_online_names (module_id, name, player_id, seq)
          values (${moduleId}, ${name}, ${playerId}, ${event.globalSeq})
          on conflict (module_id, name) do update set player_id = excluded.player_id, seq = excluded.seq`;
      }),

    PlayerMerged: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const merged = yield* entityId(event, "player");
        const target = yield* standsFor(sql, event.payload.intoPlayerId);
        // Merging a player into itself (directly or through earlier merges) would make it vanish.
        if (target === merged) return;
        // Players merged into this one earlier follow it, so the pointer never needs chasing twice.
        yield* sql`update read_players set merged_into = ${target} where id = ${merged} or merged_into = ${merged}`;
        yield* sql`update read_player_online_names set player_id = ${target} where player_id = ${merged}`;
      }),
  },
});

export const getPlayerByUser = (sql: SqlClient, userId: string): Effect.Effect<PlayerRecord | undefined, SqlError> =>
  sql.withTransaction(
    Effect.gen(function* () {
      // A user owns one player. Should the log ever hold two, the first registered answers.
      const [player] = yield* sql<{ id: string; display_name: string; user_id: string | null }>`
        select id, display_name, user_id from read_players
        where user_id = ${userId} and merged_into is null
        order by seq limit 1`;
      if (!player) return undefined;
      const onlineNames = yield* sql<{ name: string; module_id: string }>`
        select name, module_id from read_player_online_names where player_id = ${player.id} order by seq`;
      return {
        id: player.id as Id,
        displayName: player.display_name,
        ...(player.user_id === null ? {} : { userId: player.user_id }),
        onlineNames: onlineNames.map((row) => ({ name: row.name, moduleId: row.module_id })),
      };
    }),
  );

/** Every player in order of registration, merged ones included, each with the names that are theirs today. */
export const listPlayers = (sql: SqlClient): Effect.Effect<ReadonlyArray<KnownPlayer>, SqlError> =>
  sql.withTransaction(
    Effect.gen(function* () {
      const players = yield* sql<{ id: string; display_name: string; user_id: string | null; merged_into: string | null }>`
        select id, display_name, user_id, merged_into from read_players order by seq`;
      const names = yield* sql<{ player_id: string; name: string; module_id: string }>`
        select player_id, name, module_id from read_player_online_names order by seq`;
      return players.map((player) => ({
        id: player.id as Id,
        displayName: player.display_name,
        ...(player.user_id === null ? {} : { userId: player.user_id }),
        ...(player.merged_into === null ? {} : { mergedInto: player.merged_into as Id }),
        onlineNames: names
          .filter((row) => row.player_id === player.id)
          .map((row) => ({ name: row.name, moduleId: row.module_id })),
      }));
    }),
  );
