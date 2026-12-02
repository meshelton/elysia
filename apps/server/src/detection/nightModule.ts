/**
 * The game a night started by the live room is a night of (`NIGHT_MODULE`,
 * DECISIONS.md D47). A night with no game runs no detector, and the live
 * room does not know which game is being played, so a deployment that plays
 * one game says so here. Unset: nights start with no game, as before, and a
 * detector's first observations (or an admin) claim them.
 */
import * as Context from "effect/Context";

export const NightModule = Context.Reference<string | undefined>("SmashClips.NightModule", { defaultValue: () => undefined });
