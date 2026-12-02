/**
 * "Fix this match": a person's correction, checked against the match as it
 * is shown and turned into the fields a `MatchCorrected` event carries
 * (`state.ts` reads them back).
 */
import type { SmashCorrection, SmashMatch } from "./model.ts";
import { slug } from "./names.ts";

export type CorrectionFields =
  | { readonly ok: true; readonly fields: Record<string, unknown> }
  | { readonly ok: false; readonly reason: string };

const refuse = (reason: string): CorrectionFields => ({ ok: false, reason });

export const correctionFields = (correction: SmashCorrection, match: SmashMatch): CorrectionFields => {
  const fields: Record<string, unknown> = {};
  if (correction.deleted !== undefined) fields["deleted"] = correction.deleted;
  if (correction.mode !== undefined) fields["mode"] = correction.mode;

  const startedAt = correction.startedAt ?? match.startedAt;
  const endedAt = correction.endedAt ?? match.endedAt;
  if (endedAt !== undefined && !(endedAt > startedAt)) return refuse("the match must end after it starts");
  if (correction.startedAt !== undefined) fields["startedAt"] = correction.startedAt;
  if (correction.endedAt !== undefined) fields["endedAt"] = correction.endedAt;

  if (correction.stage !== undefined) {
    const stage = slug(correction.stage);
    if (stage === "") return refuse("the stage has no letters or digits in it");
    fields["smash/stage"] = stage;
  }

  // The ports in the game once this correction is applied.
  const ports = new Set(match.players.map((player) => player.port));
  if (correction.players !== undefined) {
    const byPort: Record<string, Record<string, unknown>> = {};
    for (const player of correction.players) {
      if (byPort[String(player.port)] !== undefined) return refuse(`port ${player.port} is corrected twice`);
      const character = player.character === undefined ? undefined : slug(player.character);
      if (character === "") return refuse("a character has no letters or digits in it");
      if (player.removed === true) ports.delete(player.port);
      else ports.add(player.port);
      byPort[String(player.port)] = {
        ...(player.playerId === undefined ? {} : { playerId: player.playerId }),
        ...(character === undefined ? {} : { character }),
        ...(player.team === undefined ? {} : { team: player.team }),
        // A port that is corrected is in the game, unless the correction says otherwise.
        removed: player.removed === true,
      };
    }
    fields["smash/ports"] = byPort;
  }

  if (correction.places === null) fields["smash/places"] = null;
  else if (correction.places !== undefined) {
    const places: Record<string, number> = {};
    for (const each of correction.places) {
      if (!ports.has(each.port)) return refuse(`port ${each.port} is not in this match`);
      places[String(each.port)] = each.place;
    }
    if (Object.keys(places).length !== ports.size) return refuse("give a place for every player, or none");
    if (!Object.values(places).includes(1)) return refuse("somebody has to be first");
    fields["smash/places"] = places;
  }

  if (Object.keys(fields).length === 0) return refuse("the correction changes nothing");
  return { ok: true, fields };
};
