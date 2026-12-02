/**
 * The registry of installed game modules.
 *
 * A bad module is refused when the registry is built, at startup, rather
 * than found later as an event nobody can decode.
 */
import { coreEventDefinitions, invalidModule, makeRegistry, type GameModule } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Modules, type ModulesShape } from "../services/Modules.ts";
import { NO_MODULE_ID, noModule } from "./noModule.ts";

/** The installed modules can not be used together. `message` says which one and why. */
export class ModulesInvalid extends Schema.TaggedError<ModulesInvalid>()("ModulesInvalid", {
  message: Schema.String,
}) {}

/**
 * Why this set of modules can not be installed, or undefined when it can.
 * `coreEventTypes` is the names already taken by the core's events.
 */
export const invalidModules = (
  modules: ReadonlyArray<GameModule>,
  coreEventTypes: ReadonlySet<string> = new Set(coreEventDefinitions.map((definition) => definition.type)),
): string | undefined => {
  const ids = new Set<string>();
  for (const module of modules) {
    if (module.id === NO_MODULE_ID) return `module id "${NO_MODULE_ID}" is reserved for sessions with no module`;
    if (ids.has(module.id)) return `two modules share the id "${module.id}"`;
    ids.add(module.id);

    // Checked before the naming rule so the message names the real problem:
    // a module event that would be decoded as the core event of that name.
    const collision = module.events.find((event) => coreEventTypes.has(event.type));
    if (collision) return `module "${module.id}" defines "${collision.type}", which is a core event`;

    const reason = invalidModule(module);
    if (reason) return `module "${module.id}" is invalid: ${reason}`;

    const types = new Set<string>();
    for (const event of module.events) {
      if (types.has(event.type)) return `module "${module.id}" defines "${event.type}" twice`;
      types.add(event.type);
    }
  }
  return undefined;
};

/** Look-ups over a set of modules already known to be valid. */
export const makeModules = (modules: ReadonlyArray<GameModule>): ModulesShape => {
  const byId = new Map(modules.map((module) => [module.id, module]));
  return {
    all: modules,
    // An unknown id gets the default too: a session recorded with a module
    // that was later removed must still open.
    get: (moduleId) => (moduleId === undefined ? noModule : (byId.get(moduleId) ?? noModule)),
    registry: makeRegistry([...coreEventDefinitions, ...modules.flatMap((module) => module.events)]),
  };
};

/** Provides `Modules`. Building the layer fails if the modules are not valid together. */
export const ModulesLive = (modules: ReadonlyArray<GameModule>): Layer.Layer<Modules, ModulesInvalid> =>
  Layer.effect(
    Modules,
    Effect.suspend(() => {
      const reason = invalidModules(modules);
      return reason === undefined ? Effect.succeed(makeModules(modules)) : Effect.fail(new ModulesInvalid({ message: reason }));
    }),
  );
