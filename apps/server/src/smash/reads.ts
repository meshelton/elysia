/**
 * What the Smash pages read: matches as shown, the "who is this?" queue and
 * the stats, computed from the projection's rows (`projection.ts`) with the
 * module's plain functions. Only matches of sessions whose module is Smash,
 * and never those of a deleted session.
 */
import type { Id, KnownPlayer } from "@smash-clips/core";
import {
  SMASH_MODULE_ID,
  computeStats,
  matchView,
  peopleOf,
  unknownNames,
  type SmashMatch,
  type SmashMatchState,
  type SmashPerson,
  type SmashStats,
  type UnknownName,
} from "@smash-clips/module-smash";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { listPlayers } from "../projections/players.ts";
import { ReadModelError, ReadModels } from "../services/ReadModels.ts";

export interface SmashReadsShape {
  /** A session's matches in order of start, deleted ones included (flagged). Undefined: no such Smash session. */
  readonly sessionMatches: (sessionId: Id) => Effect.Effect<ReadonlyArray<SmashMatch> | undefined, ReadModelError>;
  /** One match as shown, or undefined when there is none with this id that still counts. */
  readonly match: (matchId: Id) => Effect.Effect<SmashMatch | undefined, ReadModelError>;
  readonly stats: Effect.Effect<SmashStats, ReadModelError>;
  readonly unknownNames: Effect.Effect<ReadonlyArray<UnknownName>, ReadModelError>;
  /** Everyone a match can be given to (players not merged away), with their Smash nicknames. */
  readonly people: Effect.Effect<ReadonlyArray<SmashPerson>, ReadModelError>;
}

export class SmashReads extends Context.Service<SmashReads, SmashReadsShape>()("SmashClips.SmashReads") {}

interface Row {
  readonly state: SmashMatchState;
  readonly session_started_at: string;
}

/** Rows of matches in Smash sessions that are not deleted, oldest night first. */
const selectRows = (sql: SqlClient, where: { readonly sessionId?: Id; readonly matchId?: Id } = {}) => sql<Row>`
  select m.state, s.started_at as session_started_at
  from read_smash_matches m
  join read_sessions s on s.id = m.session_id
  where not s.deleted and s.module_id = ${SMASH_MODULE_ID}
    ${where.sessionId === undefined ? sql`` : sql`and m.session_id = ${where.sessionId}`}
    ${where.matchId === undefined ? sql`` : sql`and m.id = ${where.matchId}`}
  order by s.started_at::timestamptz, s.seq, m.seq`;

const views = (rows: ReadonlyArray<Row>, players: ReadonlyArray<KnownPlayer>) => {
  const people = peopleOf(players);
  return rows
    .flatMap((row) => {
      const match = matchView(row.state, people);
      return match === undefined ? [] : [{ match, sessionStartedAt: row.session_started_at }];
    })
    .sort((a, b) => a.sessionStartedAt.localeCompare(b.sessionStartedAt) || a.match.startedAt - b.match.startedAt);
};

export const personOf = (player: KnownPlayer): SmashPerson => ({
  id: player.id,
  displayName: player.displayName,
  hasAccount: player.userId !== undefined,
  nicknames: player.onlineNames.filter((each) => each.moduleId === SMASH_MODULE_ID).map((each) => each.name),
});

const readError = <A>(effect: Effect.Effect<A, SqlError>): Effect.Effect<A, ReadModelError> =>
  effect.pipe(Effect.mapError((error) => new ReadModelError({ message: error.message })));

/** Needs `ReadModels` only so that the tables exist (it runs the migrations) before anything here reads them. */
export const SmashReadsPostgres: Layer.Layer<SmashReads, never, SqlClient | ReadModels> = Layer.effect(
  SmashReads,
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const everything = (where?: { readonly sessionId?: Id; readonly matchId?: Id }) =>
      // One transaction, so the matches and the players are from the same moment.
      readError(
        sql.withTransaction(
          Effect.gen(function* () {
            const players = yield* listPlayers(sql);
            return { players, games: views(yield* selectRows(sql, where), players) };
          }),
        ),
      );
    return {
      sessionMatches: (sessionId) =>
        Effect.gen(function* () {
          const [session] = yield* readError(
            sql<{ id: string }>`select id from read_sessions where id = ${sessionId} and not deleted and module_id = ${SMASH_MODULE_ID}`,
          );
          if (session === undefined) return undefined;
          return (yield* everything({ sessionId })).games.map((game) => game.match);
        }),
      match: (matchId) => everything({ matchId }).pipe(Effect.map(({ games }) => games[0]?.match)),
      stats: everything().pipe(Effect.map(({ games, players }) => computeStats(games, players))),
      unknownNames: everything().pipe(Effect.map(({ games }) => unknownNames(games.map((game) => game.match)))),
      people: readError(listPlayers(sql)).pipe(
        Effect.map((players) => players.filter((player) => player.mergedInto === undefined).map(personOf)),
      ),
    };
  }),
);
