/**
 * The real implementations, wired together. This is the one place that
 * chooses them; everything else depends on the service interfaces.
 */
import * as PgClient from "@effect/sql-pg/PgClient";
import { Id } from "@smash-clips/core";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { SessionAssemblyInProcess } from "../assembly/index.ts";
import { LiveKitLive } from "../livekit/LiveKitLive.ts";
import { liveDetection } from "../detection/LiveDetection.ts";
import { NightModule } from "../detection/nightModule.ts";
import { sessionDetection } from "../detection/SessionDetectionWorkflow.ts";
import { matchWatchable } from "../matches/MatchWatchableWorkflow.ts";
import { makeSessionAssemblyInProcess } from "../assembly/SessionAssemblyWorkflow.ts";
import { RelayLive } from "../relay/client.ts";
import { LiveRoomOverRelay } from "../relay/liveRoom.ts";
import { lookAtRelayAtStart, relayNights } from "../relay/RoomWorkflows.ts";
import { WorkflowEngineLive } from "../workflows/engine.ts";
import {
  clipRequestedTrigger,
  everyWorkflow,
  matchEndedTrigger,
  relayRoomCloseTrigger,
  sessionAssembledTrigger,
  sessionEndedTrigger,
} from "../workflows/installed.ts";
import { workflowRuns } from "../workflows/runs.ts";
import { workflowTriggers } from "../workflows/triggers.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { AuthLive } from "../auth/index.ts";
import { ClipperFfmpeg, ClipRenderingInProcess, makeClipRenderingRemote } from "../clipper/index.ts";
import { ClipCommandsDirect, MatchCommandsDirect, PlayerCommandsDirect, SessionCommandsDirect } from "../domain/index.ts";
import { EventStoreMigrations, EventStorePostgres } from "../eventstore/index.ts";
import { MediaStoreS3 } from "../media/MediaStoreS3.ts";
import { ModuleServicesLive } from "../modules/installed.ts";
import { ReadModelsPostgres } from "../projections/index.ts";
import { Auth } from "../services/Auth.ts";
import { CompanionLive } from "../services/Companion.ts";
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
  const commands = Layer.mergeAll(SessionCommandsDirect, ClipCommandsDirect, PlayerCommandsDirect, MatchCommandsDirect);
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
        discord: config.discord,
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

/**
 * LiveKit. With no keys configured the live room is simply off: a throwaway
 * secret is used, so no token is ever handed out (joining needs a host) and
 * no webhook can pass verification.
 */
const liveKit = (config: ServerConfig) =>
  LiveKitLive(
    config.liveKit === undefined
      ? { apiKey: "unconfigured", apiSecret: randomBytes(32).toString("hex") }
      : { ...config.liveKit, recordings: config.media },
  );

/**
 * Durable work (DECISIONS.md D39): clip rendering, session assembly and, when
 * switched on, the match workflow; the triggers that start them from the
 * event log; and the admin's view of their runs. All of it runs on the
 * workflow engine in this process, which keeps its state in Postgres, so
 * nothing here is "resumed at start-up": the engine goes on with every run
 * it has, and the triggers start whatever the log says was never started.
 */
const durableWork = (config: ServerConfig) => {
  // With a renderer configured, clips go there and this process is the
  // fallback (DECISIONS.md D33). Without one, they are rendered here.
  const rendering = (config.renderer ? makeClipRenderingRemote(config.renderer) : ClipRenderingInProcess).pipe(
    Layer.provide(ClipperFfmpeg),
  );
  const onRelay = config.liveBackend === "relay";
  const registered = Layer.mergeAll(
    rendering,
    // On the relay, assembly waits for the room's report instead of asking LiveKit what is still recording.
    onRelay ? makeSessionAssemblyInProcess({ recorder: "relay" }) : SessionAssemblyInProcess,
    // And a match can be cut from the live pieces while the night is still going.
    config.matchWorkflow ? matchWatchable({ livePieces: onRelay }) : Layer.empty,
    // The offline pass of a game's detector over an assembled night (D47).
    config.detection.offline ? sessionDetection({ programs: config.detection.programs }) : Layer.empty,
  );
  const triggers = workflowTriggers([
    clipRequestedTrigger,
    sessionEndedTrigger,
    ...(config.matchWorkflow ? [matchEndedTrigger] : []),
    ...(config.detection.offline ? [sessionAssembledTrigger] : []),
    // An ended night's room is seen through to closed, however it ended.
    ...(onRelay ? [relayRoomCloseTrigger] : []),
  ]);
  // The workflows are registered before the triggers start them.
  return Layer.mergeAll(triggers, workflowRuns(everyWorkflow)).pipe(Layer.provideMerge(registered));
};

/** What stands under everything else: the modules, LiveKit, the workflow engine, the read side, the bucket, the log. */
const foundations = (config: ServerConfig) =>
  // Assembly asks LiveKit what is still recording; the match workflow asks the modules for highlights.
  // The game modules and what they bring: the detector's entry point, highlights, their reads.
  Layer.mergeAll(liveKit(config), ModuleServicesLive).pipe(
    Layer.provideMerge(WorkflowEngineLive),
    Layer.provideMerge(ReadModelsPostgres),
    Layer.provideMerge(mediaStore(config)),
    Layer.provideMerge(writeSide(config)),
  );

const site = (config: ServerConfig) => {
  const auth = bootstrap(config).pipe(Layer.provideMerge(accounts(config)));
  return Layer.mergeAll(
    durableWork(config),
    auth,
    // Links for the desktop companion are signed with the same secret as sign-in.
    CompanionLive({ secret: config.authSecret, baseUrl: config.baseUrl }),
  );
};

/** Every service the HTTP application needs, with LiveKit running the live room (`serveSite`). */
export const services = (config: ServerConfig) => site(config).pipe(Layer.provideMerge(foundations(config)));

/**
 * The relay running the live room (DECISIONS.md D43): its client, the two
 * durable waits, the live room over it, and one look at the relay as the
 * server starts (the API may have been away while a night went on).
 */
const relayRoom = (config: ServerConfig) => {
  if (config.relay === undefined) throw new Error("the relay's settings are missing: readConfig sets them when LIVE_BACKEND is relay");
  // While a night is on, its game feed is watched by its game's detector (D47).
  const live = config.detection.live
    ? liveDetection({
        programs: config.detection.programs,
        decoder: config.detection.decoder ?? ["python3", fileURLToPath(new URL("../../../../packages/vision/live/decode.py", import.meta.url))],
      })
    : Layer.empty;
  return Layer.mergeAll(lookAtRelayAtStart, live, Layer.succeed(NightModule, config.detection.nightModule)).pipe(
    Layer.provideMerge(LiveRoomOverRelay),
    Layer.provideMerge(relayNights(config.relay.emptyRoomSeconds === undefined ? {} : { emptyRoomSeconds: config.relay.emptyRoomSeconds })),
    Layer.provideMerge(RelayLive(config.relay)),
  );
};

/** Every service the HTTP application needs, with the relay running the live room (`serveRelaySite`). */
export const relayServices = (config: ServerConfig) =>
  site(config).pipe(Layer.provideMerge(relayRoom(config)), Layer.provideMerge(foundations(config)));
