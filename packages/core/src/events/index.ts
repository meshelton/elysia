import { clipEvents } from "./clip.ts";
import { makeRegistry, type DecodedEvent } from "./define.ts";
import { matchEvents } from "./match.ts";
import { playerEvents } from "./player.ts";
import { sessionEvents } from "./session.ts";

export * from "./clip.ts";
export * from "./common.ts";
export * from "./define.ts";
export * from "./match.ts";
export * from "./player.ts";
export * from "./session.ts";

/** Every core event. A game module adds its own definitions to make the full registry. */
export const coreEventDefinitions = [...sessionEvents, ...matchEvents, ...playerEvents, ...clipEvents] as const;

export const coreEvents = makeRegistry(coreEventDefinitions);

/** Any core event, decoded: a union to `switch` on by `type`. */
export type CoreEvent = DecodedEvent<(typeof coreEventDefinitions)[number]>;
