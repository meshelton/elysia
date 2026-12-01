/**
 * The real implementations, wired together. This is the one place that
 * chooses them; everything else depends on the service interfaces.
 */
import * as PgClient from "@effect/sql-pg/PgClient";
import { newId } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { AuthLive } from "../auth/index.ts";
import { ClipperFfmpeg, ClipRenderingInProcess } from "../clipper/index.ts";
import { ClipCommandsDirect, PlayerCommandsDirect, SessionCommandsDirect } from "../domain/index.ts";
import { EventStoreMigrations, EventStorePostgres } from "../eventstore/index.ts";
import { MediaStoreS3 } from "../media/MediaStoreS3.ts";
import { ModulesLive } from "../modules/index.ts";
import { ReadModelsPostgres } from "../projections/index.ts";
import { Auth } from "../services/Auth.ts";
import { PlayerCommands } from "../services/Commands.ts";
import type { ServerConfig } from "./config.ts";

/** Postgres, the event log on it, and the commands that write to the log. */
export const writeSide = (config: ServerConfig) => {
  const postgres = PgClient.layer({ url: Redacted.make(config.databaseUrl) });
  const store = EventStorePostgres.pipe(Layer.provideMerge(EventStoreMigrations), Layer.provideMerge(postgres));
  const commands = Layer.mergeAll(SessionCommandsDirect, ClipCommandsDirect, PlayerCommandsDirect);
  return commands.pipe(Layer.provideMerge(store));
};

export const mediaStore = (config: ServerConfig) => MediaStoreS3(config.media);

/**
 * Accounts. Each new user gets a player of their own (DESIGN.md: "each user
 * owns one player"), keyed on the user id so a retry never makes two.
 */
const accounts = (config: ServerConfig) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const players = yield* PlayerCommands;
      return AuthLive({
        databaseUrl: config.databaseUrl,
        baseUrl: config.baseUrl,
        secret: config.authSecret,
        onUserCreated: (user) =>
          players.register(
            { playerId: newId(), displayName: user.name, userId: user.id },
            { cause: { _tag: "System" }, idempotencyKey: `player-for-user:${user.id}` },
          ),
      });
    }),
  );

/** Creates the first admin from configuration when the site has no users yet. */
const bootstrap = (config: ServerConfig) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      if (!config.bootstrapAdmin) return;
      const auth = yield* Auth;
      yield* auth.bootstrapAdmin(config.bootstrapAdmin);
    }),
  );

/** Every service the HTTP application needs. */
export const services = (config: ServerConfig) => {
  const rendering = ClipRenderingInProcess.pipe(Layer.provide(ClipperFfmpeg));
  const auth = bootstrap(config).pipe(Layer.provideMerge(accounts(config)));
  return Layer.mergeAll(rendering, auth, ModulesLive([])).pipe(
    Layer.provideMerge(ReadModelsPostgres),
    Layer.provideMerge(mediaStore(config)),
    Layer.provideMerge(writeSide(config)),
  );
};
