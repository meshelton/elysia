/**
 * The real implementations, wired together. This is the one place that
 * chooses them; everything else depends on the service interfaces.
 */
import * as PgClient from "@effect/sql-pg/PgClient";
import { Id } from "@smash-clips/core";
import { createHash } from "node:crypto";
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
import { ClipRendering } from "../services/Clipper.ts";
import { PlayerCommands } from "../services/Commands.ts";
import type { ServerConfig } from "./config.ts";

/** The id of the player a user owns: always the same for the same user. */
export const playerIdFor = (userId: string): Id => {
  const bytes = createHash("sha256").update(`player-for-user/${userId}`).digest().subarray(0, 16);
  // Shaped as a name-based UUID (version 5, RFC variant).
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return Id.make(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`);
};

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
            // The player's id comes from the user's id, so a second attempt
            // lands on the same stream and is refused there. A random id
            // would start a second stream and make a second player.
            { playerId: playerIdFor(user.id), displayName: user.name, userId: user.id },
            { cause: { _tag: "System" }, idempotencyKey: `player-for-user:${user.id}` },
          ).pipe(Effect.catchTag("Rejected", () => Effect.void)),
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

/** After a crash or a hard stop, pick up the clips whose render died with the process. */
const resume = Layer.effectDiscard(
  Effect.gen(function* () {
    const rendering = yield* ClipRendering;
    yield* rendering.resumeUnfinished;
  }),
);

/** Every service the HTTP application needs. */
export const services = (config: ServerConfig) => {
  const rendering = ClipRenderingInProcess.pipe(Layer.provide(ClipperFfmpeg));
  const auth = bootstrap(config).pipe(Layer.provideMerge(accounts(config)));
  return Layer.mergeAll(resume.pipe(Layer.provideMerge(rendering)), auth, ModulesLive([])).pipe(
    Layer.provideMerge(ReadModelsPostgres),
    Layer.provideMerge(mediaStore(config)),
    Layer.provideMerge(writeSide(config)),
  );
};
