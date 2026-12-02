/**
 * The game modules this deployment has, and everything on the server that
 * exists because of them. This file and `projections/ReadModelsPostgres.ts`
 * (the list of projections) are the only places that name a module; adding a
 * game means adding it here.
 */
import { smashModule } from "@smash-clips/module-smash";
import * as Layer from "effect/Layer";
import { DetectionDirect } from "../detection/index.ts";
import { PlayerDirectoryPostgres } from "../projections/PlayerDirectoryPostgres.ts";
import { SmashApiRoutes, SmashReadsPostgres } from "../smash/index.ts";
import { HighlightsLive } from "./HighlightsLive.ts";
import { ModulesLive } from "./ModulesLive.ts";

export const installedModules = [smashModule];

/**
 * `Modules`, the detector's entry point (`Detection`), highlights, and each
 * module's own reads. Needs the event store, the read models and Postgres.
 */
export const ModuleServicesLive = Layer.mergeAll(DetectionDirect, HighlightsLive, SmashReadsPostgres).pipe(
  Layer.provideMerge(Layer.mergeAll(ModulesLive(installedModules), PlayerDirectoryPostgres)),
);

/** Each module's HTTP API, to serve next to the core's. */
export const ModuleApisLive = SmashApiRoutes;
