/**
 * Where game modules plug into the site. Generic pages (the viewer, the
 * admin page, the navigation) ask this file what the installed modules add
 * and render it; they never import a module's code themselves. Adding a
 * game means adding one line to `moduleUis`.
 */
import type { SessionDetail } from "@smash-clips/core";
import type { ComponentType } from "react";
import { smashUi } from "../features/smash/index.tsx";

export interface ModuleUi {
  /** The game module's id, as a session carries it. */
  readonly id: string;
  /**
   * Shown on the page of a session of this game, in place of the plain list
   * of matches. `onJump` moves the player to a moment on the session's timeline.
   */
  readonly SessionPanel?: ComponentType<{ session: SessionDetail; onJump: (time: number) => void }>;
  /** Pages of the module's own, for members: each gets a link in the navigation. */
  readonly pages?: ReadonlyArray<{ readonly path: string; readonly label: string; readonly Page: ComponentType }>;
  /** Sections the module adds to the admin page. */
  readonly AdminSections?: ComponentType;
}

export const moduleUis: ReadonlyArray<ModuleUi> = [smashUi];

/** What the session's game module adds to the site, if the session has one and it adds anything. */
export const moduleUi = (moduleId: string | undefined): ModuleUi | undefined =>
  moduleId === undefined ? undefined : moduleUis.find((ui) => ui.id === moduleId);
