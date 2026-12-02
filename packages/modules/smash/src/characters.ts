/**
 * The fighters of Super Smash Bros. Ultimate, by their English names, and a
 * few stages people pick most. A fighter's id is `slug(name)` (see
 * `names.ts`): `mario`, `banjo-kazooie`, `mr-game-watch`, `pokemon-trainer`.
 *
 * The lists are for showing names and filling pick lists. Nothing refuses an
 * id that is not here: a detector may know a fighter this file does not.
 */
import { slug } from "./names.ts";

export const FIGHTERS: ReadonlyArray<string> = [
  "Mario", "Donkey Kong", "Link", "Samus", "Dark Samus", "Yoshi", "Kirby", "Fox", "Pikachu", "Luigi", "Ness",
  "Captain Falcon", "Jigglypuff", "Peach", "Daisy", "Bowser", "Ice Climbers", "Sheik", "Zelda", "Dr. Mario", "Pichu",
  "Falco", "Marth", "Lucina", "Young Link", "Ganondorf", "Mewtwo", "Roy", "Chrom", "Mr. Game & Watch", "Meta Knight",
  "Pit", "Dark Pit", "Zero Suit Samus", "Wario", "Snake", "Ike", "Pokémon Trainer", "Diddy Kong", "Lucas", "Sonic",
  "King Dedede", "Olimar", "Lucario", "R.O.B.", "Toon Link", "Wolf", "Villager", "Mega Man", "Wii Fit Trainer",
  "Rosalina & Luma", "Little Mac", "Greninja", "Mii Brawler", "Mii Swordfighter", "Mii Gunner", "Palutena", "Pac-Man",
  "Robin", "Shulk", "Bowser Jr.", "Duck Hunt", "Ryu", "Ken", "Cloud", "Corrin", "Bayonetta", "Inkling", "Ridley",
  "Simon", "Richter", "King K. Rool", "Isabelle", "Incineroar", "Piranha Plant", "Joker", "Hero", "Banjo & Kazooie",
  "Terry", "Byleth", "Min Min", "Steve", "Sephiroth", "Pyra/Mythra", "Kazuya", "Sora",
];

export const STAGES: ReadonlyArray<string> = [
  "Battlefield", "Small Battlefield", "Final Destination", "Pokémon Stadium 2", "Smashville", "Town and City",
  "Kalos Pokémon League", "Hollow Bastion", "Yoshi's Story", "Lylat Cruise", "Northern Cave",
];

const byId = (names: ReadonlyArray<string>): ReadonlyMap<string, string> => new Map(names.map((name) => [slug(name), name]));

const fighterNames = byId(FIGHTERS);
const stageNames = byId(STAGES);

/** `captain-falcon` as `Captain Falcon`. An id that is not in the list is shown with its dashes as spaces. */
const titled = (id: string): string =>
  id
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");

export const fighterName = (id: string): string => fighterNames.get(id) ?? titled(id);
export const stageName = (id: string): string => stageNames.get(id) ?? titled(id);
