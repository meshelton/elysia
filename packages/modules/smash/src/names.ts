/**
 * Matching a nickname read off the screen to the nicknames people are known
 * by. There are only a handful of known names, so the reader does not have
 * to be right, only closer to one name than to any other.
 */
import type { Id } from "@smash-clips/core";
import type { NameMatch } from "./events.ts";

/** A name as stored: whitespace tidied, compatibility forms folded, at most 64 characters. */
export const tidyName = (raw: string): string => raw.normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, 64);

/**
 * What two spellings of one name have in common: case and spacing dropped,
 * and the characters a reader mixes up (0 and O, 1 and l and I, 5 and S…)
 * made the same.
 */
export const nameKey = (name: string): string =>
  tidyName(name)
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/0/g, "o")
    .replace(/[1|!]/g, "l")
    .replace(/i/g, "l")
    .replace(/5/g, "s")
    .replace(/8/g, "b")
    .replace(/2/g, "z");

/** The number of single-character edits (insert, delete, replace) between two strings. */
export const editDistance = (a: string, b: string): number => {
  if (a === b) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row.push(Math.min(previous[j]! + 1, row[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    previous = row;
  }
  return previous[b.length]!;
};

/** How many edits a name of this length may be off by and still match: none up to 3 characters, then one per 4. */
export const allowedEdits = (length: number): number => (length <= 3 ? 0 : Math.max(1, Math.floor(length / 4)));

export interface KnownName {
  readonly name: string;
  readonly playerId: Id;
}

/**
 * The player a name on screen belongs to, or undefined when nobody known is
 * called anything like it (a "who is this?").
 *
 * - `exact`: the same name, ignoring case and spacing.
 * - `fuzzy`: the closest known name, within the allowed edits, and closer
 *   than any name belonging to a different player. Two players whose names
 *   are equally close leave it unmatched rather than guessed.
 */
export const matchName = (
  raw: string,
  known: ReadonlyArray<KnownName>,
): { readonly playerId: Id; readonly nameMatch: NameMatch } | undefined => {
  const name = tidyName(raw);
  if (name === "") return undefined;
  const plain = name.toLowerCase().replace(/\s+/g, "");
  const exact = known.find((each) => tidyName(each.name).toLowerCase().replace(/\s+/g, "") === plain);
  if (exact) return { playerId: exact.playerId, nameMatch: "exact" };

  const key = nameKey(name);
  let best: { playerId: Id; distance: number } | undefined;
  let rivalDistance = Infinity;
  for (const each of known) {
    const distance = editDistance(key, nameKey(each.name));
    if (best === undefined || distance < best.distance) {
      if (best !== undefined && best.playerId !== each.playerId) rivalDistance = Math.min(rivalDistance, best.distance);
      best = { playerId: each.playerId, distance };
    } else if (each.playerId !== best.playerId) {
      rivalDistance = Math.min(rivalDistance, distance);
    }
  }
  if (best === undefined || best.distance > allowedEdits(key.length) || rivalDistance <= best.distance) return undefined;
  return { playerId: best.playerId, nameMatch: "fuzzy" };
};

/** An id for a character or a stage: lowercase, with dashes for anything that is not a letter or a digit. */
export const slug = (text: string): string =>
  text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
