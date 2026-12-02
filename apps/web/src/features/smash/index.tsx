/**
 * The Smash module's pages. The rest of the site reaches them only through
 * `smashUi`, which `src/modules/index.ts` lists.
 *
 *   SessionMatches  a session's games, with "Fix this match"
 *   StatsPage       ratings, records, head-to-head, characters, stages, duos
 *   SmashAdmin      the "who is this?" queue and everyone's nicknames
 *   format.ts       the wording, and the fix form's logic, as plain functions
 */
import { SMASH_MODULE_ID } from "@smash-clips/module-smash";
import type { ModuleUi } from "../../modules/index.ts";
import { SessionMatches } from "./SessionMatches.tsx";
import { SmashAdmin } from "./SmashAdmin.tsx";
import { StatsPage } from "./StatsPage.tsx";

export const SMASH_STATS_PATH = "/smash/stats";

export const smashUi: ModuleUi = {
  id: SMASH_MODULE_ID,
  SessionPanel: SessionMatches,
  pages: [{ path: SMASH_STATS_PATH, label: "Stats", Page: StatsPage }],
  AdminSections: SmashAdmin,
};
