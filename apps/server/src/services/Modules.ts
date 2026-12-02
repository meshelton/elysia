/** The game modules this deployment knows, plus the "no module" default. */
import type { EventRegistry, GameModule } from "@smash-clips/core";
import * as Context from "effect/Context";

export interface ModulesShape {
  /** Every installed module. Does not include the default. */
  readonly all: ReadonlyArray<GameModule>;
  /** The module with this id, or the "no module" default for undefined or an unknown id. */
  readonly get: (moduleId: string | undefined) => GameModule;
  /** Decodes every event this deployment can meet in the log: the core's and every installed module's. */
  readonly registry: EventRegistry;
}

export class Modules extends Context.Service<Modules, ModulesShape>()("SmashClips.Modules") {}
