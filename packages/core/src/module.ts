/**
 * The game-module interface.
 *
 * The core knows nothing about any particular game. Everything game-specific
 * comes from a module; a session with no module still works (room, feeds,
 * recording, markers, manual clips).
 *
 * Phase 2 holds only the parts the core already uses. Detection, entities,
 * infrastructure and UI are added when the first real module needs them
 * (phase 6), and the interface is not called stable until a second game fits.
 */
import type { EventDefinition, DecodedEvent } from "./events/define.ts";
import type { ClipLayout } from "./events/clip.ts";
import type { AssembledTrack } from "./events/session.ts";
import type { Id } from "./ids.ts";

export interface Highlight {
  /** A moment on the session's timeline, in seconds. */
  readonly at: number;
  readonly label: string;
  /** Tracks worth showing, e.g. the players involved. */
  readonly trackIds: ReadonlyArray<Id>;
}

export interface GameModule {
  /** Also the namespace of the module's events: `<id>/<EventName>`. */
  readonly id: string;
  readonly name: string;
  /** Match modes, e.g. `1v1`. Empty when the game has no matches. */
  readonly modes: ReadonlyArray<string>;
  /** One screen everyone watches, or one point-of-view feed per player. */
  readonly feedLayout: "shared-screen" | "pov-per-player";
  /** The module's own events. Every `type` must start with `<id>/`. */
  readonly events: ReadonlyArray<EventDefinition>;
  /** True when matches have a ranked outcome, which turns on ratings. */
  readonly rankedOutcome: boolean;
  /** The track whose start is the session's time zero. */
  readonly referenceTrack: (tracks: ReadonlyArray<AssembledTrack>) => AssembledTrack | undefined;
  /**
   * Layouts this game adds to the generic ones (see `layoutPresets`), e.g. a
   * "kill cam" of two players' views. Optional.
   */
  readonly layouts?: (tracks: ReadonlyArray<AssembledTrack>) => ReadonlyArray<{ readonly name: string; readonly layout: ClipLayout }>;
  /** Moments worth a one-click clip, from the module's own events. */
  readonly highlights: (events: ReadonlyArray<DecodedEvent>) => ReadonlyArray<Highlight>;
}

/** With no module, time zero is the first game track, or failing that the first track. */
export const defaultReferenceTrack = (tracks: ReadonlyArray<AssembledTrack>): AssembledTrack | undefined =>
  tracks.find((track) => track.kind === "game") ?? tracks[0];

/** A reason the module breaks the interface's rules, or undefined when it is fine. */
export const invalidModule = (module: GameModule): string | undefined => {
  if (!/^[a-z][a-z0-9-]*$/.test(module.id)) return `module id "${module.id}" must be lowercase letters, digits and dashes`;
  const stray = module.events.find((event) => !event.type.startsWith(`${module.id}/`));
  if (stray) return `event "${stray.type}" must be named "${module.id}/…"`;
  return undefined;
};
