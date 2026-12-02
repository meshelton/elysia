/**
 * What the Smash detector reports: THE SPEC the vision side is written
 * against (DESIGN.md "Smash module: detection and stats").
 *
 * A detector watches one game feed and emits observations as plain JSON,
 * one per thing seen or heard:
 *
 *   { "kind": "go", "at": 132.4, "data": {} }
 *
 * - `kind` is one of the kinds below.
 * - `at` is when it happened, in seconds on the feed's own timeline. Whoever
 *   passes the observation on adds the track's offset, the session id, the
 *   feed id and the run id (`live`, or one id per offline run).
 * - `data` is the kind's own data, described by the schemas in this file.
 *
 * The detector never decides what is a match or who won. It says what is on
 * screen (or in the sound); the rules (`rules.ts`) turn that into events.
 * Every number of seconds mentioned below is in `TIMING` there.
 *
 * ## Where each kind may come from
 *
 * `go` and `game-set` carry no picture data on purpose: the announcer's
 * countdown and "GAME!" are easier to hear than the splashes are to see, so
 * the first detector will probably take both from the game's sound. Either
 * source may send them, and both may (repeats are harmless). Everything else
 * is read off the picture.
 *
 * ## What the rules expect of a detector
 *
 * - **Steady readings.** Report a value once it has held for a few frames.
 *   The rules keep no memory between observations except the events already
 *   recorded, so they cannot outvote a single wrong frame: for a meter's
 *   character, stock count and colour, and for the stage, the first reading
 *   in a game stays (the results screen and a person's fix can still
 *   override it). A stock count read too low becomes a KO that only a
 *   person can take away.
 * - **Report changes, not frames.** A `hud` every frame is harmless but
 *   pointless. Send one when the HUD appears and whenever something on it
 *   changes; a few a second at most.
 * - **Send everything again if unsure.** Repeats are ignored: an observation
 *   with the same run, feed, time (to the millisecond), kind and port is the
 *   same observation, and the same thing reported twice at slightly
 *   different times (a `go` 0.2 s after a `go`, a `ko` 1 s after a `ko` of
 *   the same port) is recognised too.
 * - **Order does not have to be perfect.** A batch is sorted by time before
 *   it is applied, and an observation that arrives after its game has ended
 *   is still filed under that game by its time. Out of order across batches,
 *   the facts come out the same (who played, how many stocks each lost, who
 *   won); a time may be off by a moment, e.g. a KO first noticed from the
 *   stock count is timed at that reading.
 * - **Missing pieces are filled in where they can be.** A missed `go` is
 *   replaced by the meters having been on screen for 10 seconds, a missed
 *   `game-set` by the results screen, a screen change or the next `go`, a
 *   missed `ko` by the stock count in a later `hud` or `ko`.
 * - **What is not handled:** two games in a row with neither a `go`, a
 *   `game-set`, a `screen` nor a `results` between them are one game.
 *
 * ## The screen states and what to send in each
 *
 * | Screen                         | Send                                                          |
 * | ------------------------------ | ------------------------------------------------------------- |
 * | Menus, lobby                   | `screen` `menu` on entering                                   |
 * | Character select               | `screen` `character-select` on entering                       |
 * | Stage select                   | `screen` `stage-select` on entering                           |
 * | Loading                        | `screen` `loading` on entering                                |
 * | In game: countdown and "GO!"   | `hud` when the meters appear; `go` at "GO!"; `stage`          |
 * | In game                        | `hud` on changes; `ko` and `ko-credit` as they happen         |
 * | "GAME!"                        | `game-set`                                                    |
 * | Results                        | `screen` `results`; `results` once the detailed screen reads  |
 *
 * ## How a game is found
 *
 * Meters appearing with no game going on make a game **pending**. The `go`
 * that follows within 20 seconds starts it, at the time of the `go`. If no
 * `go` comes, the next thing seen in it 10 seconds or more after the meters
 * appeared starts it at the time they appeared. A `go` with no meters
 * before it starts a game by itself. Meters followed by nothing for a
 * minute were not a game: the next meters are a new one. (A `ko` is proof
 * enough, though, and still starts the game its meters belong to.)
 *
 * ## Ports
 *
 * A player is known within a game by their **port**: the position of their
 * damage meter, counted from the left, starting at 1. The results screen's
 * panels are in the same order, so `results` uses the same numbers.
 *
 * ## Text
 *
 * Characters and stages are ids: the English name, lowercased, with
 * anything that is not a letter or digit turned into a dash (`mario`,
 * `banjo-kazooie`, `pokemon-stadium-2`). The rules tidy what they are sent
 * the same way, so `"Mii Brawler"` is accepted as `mii-brawler`.
 * `characters.ts` has the list for fighters. Names are sent as read off the
 * screen; the rules do the matching against known nicknames.
 */
import type { Observation } from "@smash-clips/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A meter's position from the left, starting at 1. Ultimate shows at most eight. */
export const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 }));
export type Port = typeof Port.Type;

/**
 * A meter's colour. With teams off these follow the port (red, blue, yellow,
 * green); in a team battle they are the team's colour, which is how the rules
 * tell a 2v2 from a four-player free-for-all.
 */
export const MeterColour = Schema.Literals(["red", "blue", "yellow", "green"]);
export type MeterColour = typeof MeterColour.Type;

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 99 }));
const Percent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 999.9 }));

/** One damage meter as read from the HUD. Leave out whatever could not be read in this frame. */
export const Meter = Schema.Struct({
  port: Port,
  colour: Schema.optionalKey(MeterColour),
  /** The Switch nickname in the meter, as read (online play always shows it). */
  name: Schema.optionalKey(Text),
  /** The fighter's id, from the portrait. */
  character: Schema.optionalKey(Text),
  /** Stock icons showing. */
  stocks: Schema.optionalKey(Count),
  /** The damage percent. Noisy; the rules only pass it on with a KO. */
  percent: Schema.optionalKey(Percent),
});
export type Meter = typeof Meter.Type;

/**
 * `go`: "GO!", seen or heard. The game starts here.
 *
 * - With meters pending for at most 20 seconds, it starts that game.
 * - A second `go` within 10 seconds of a start is ignored.
 * - A `go` later than that while a game is still open means its "GAME!" was
 *   missed: that game ends here and a new one starts.
 * - A `go` timed inside a game that has already ended is ignored.
 */
export const Go = Schema.Struct({});

/**
 * `game-set`: "GAME!", seen or heard. The game ends here.
 *
 * Ignored when no game is open, or less than 10 seconds after the start.
 * When every player is known and the stocks lost say who is left standing,
 * the end records the placements; otherwise it records no winner.
 */
export const GameSet = Schema.Struct({});

/**
 * `hud`: the damage meters, all of the ones on screen in one observation.
 *
 * - The meters say who is in the game and its mode: 2 meters is `1v1`, 3 is
 *   `ffa`, 4 is `2v2` when the colours pair up and `ffa` otherwise. A meter
 *   may be added during the first 20 seconds; one that first shows up later
 *   is ignored.
 * - With no game going on, a `hud` of at least two meters makes a game
 *   pending (see "How a game is found"). Within 15 seconds of a game's end
 *   it is taken for that game's HUD still on screen, and ignored.
 * - For each thing on a meter the first reading in a game stays. A name is
 *   the exception: a later reading that matches a known nickname replaces
 *   one that matched nobody.
 * - A stock count lower than the KOs seen account for becomes the missing
 *   KOs, marked `inferred` and timed at this observation. This also holds
 *   for the HUD in the 5 seconds after "GAME!", which shows the last stock
 *   gone; nothing else is read from it then.
 */
export const Hud = Schema.Struct({
  meters: Schema.Array(Meter).check(Schema.isMaxLength(8)),
});

/**
 * `stage`: the stage, from the first in-game frames.
 *
 * It belongs to the game going on at its time, or to one found at most 10
 * seconds after it. Otherwise it is dropped. The first reading in a game
 * stays.
 */
export const Stage = Schema.Struct({ stage: Text });

/**
 * `ko`: a meter "exploded": this port lost a stock.
 *
 * - A second `ko` for the same port within 3 seconds is the same KO. So is
 *   one that arrives after a later stock count has already counted it.
 * - A `ko` up to 5 seconds after "GAME!" still counts: the last stock goes
 *   as the splash appears.
 * - A `ko` for a port that is not in the game, or that has no stocks left,
 *   is ignored.
 * - `stocks` lower than the KOs seen account for adds the missing KOs,
 *   marked `inferred`.
 */
export const Ko = Schema.Struct({
  /** Who lost the stock. */
  port: Port,
  /** Stock icons left afterwards, when they could be counted. */
  stocks: Schema.optionalKey(Count),
  /** The damage they were at. */
  percent: Schema.optionalKey(Percent),
});

/**
 * `ko-credit`: a meter briefly showed flames: this port got a KO.
 *
 * It is matched to the nearest `ko` of another port within 3 seconds, in
 * either order (`derive.ts`). A second credit for the same port within 3
 * seconds is the same credit. In a two-player game a KO nobody was credited
 * for is assumed to be the other player's.
 */
export const KoCredit = Schema.Struct({
  /** Who got the KO. */
  port: Port,
  /** Who lost the stock, when the detector can tell. */
  victimPort: Schema.optionalKey(Port),
});

/** One player's panel on the detailed results screen. */
export const ResultsPlayer = Schema.Struct({
  port: Port,
  /** 1 is the winner. Players on the winning team of a team battle both have 1. */
  place: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
  name: Schema.optionalKey(Text),
  character: Schema.optionalKey(Text),
  /** The team's colour, in a team battle. */
  team: Schema.optionalKey(MeterColour),
  kos: Schema.optionalKey(Count),
  falls: Schema.optionalKey(Count),
  selfDestructs: Schema.optionalKey(Count),
  damageGiven: Schema.optionalKey(Percent),
  damageTaken: Schema.optionalKey(Percent),
});
export type ResultsPlayer = typeof ResultsPlayer.Type;

/**
 * `results`: the detailed results screen, read once it is whole.
 *
 * **The results screen always wins**: where it disagrees with what was seen
 * during the game (who played, their characters, who placed where, how many
 * KOs and falls) its numbers are the ones shown and counted, and the page
 * says where the two differed. It belongs to the last game that started
 * before it, if that game ended at most 3 minutes earlier; if that game is
 * still open, the results end it. A later reading that differs replaces the
 * earlier one; the same reading again changes nothing.
 */
export const Results = Schema.Struct({
  players: Schema.Array(ResultsPlayer).check(Schema.isMinLength(2), Schema.isMaxLength(8)),
});

/** The detector's screen states (DESIGN.md), as it enters each. */
export const ScreenState = Schema.Literals(["menu", "character-select", "stage-select", "loading", "in-game", "results"]);

/**
 * `screen`: the screen changed.
 *
 * Only used as a fallback: any state other than `in-game` ends a game that
 * is still open and at least 10 seconds old (a missed "GAME!", or a game
 * quit from the pause menu). The HUD disappearing is not a state: it also
 * vanishes for a moment during some attacks.
 */
export const Screen = Schema.Struct({ state: ScreenState });

/** Every kind, with its data. */
export const observationKinds = {
  go: Go,
  "game-set": GameSet,
  hud: Hud,
  stage: Stage,
  ko: Ko,
  "ko-credit": KoCredit,
  results: Results,
  screen: Screen,
} as const;

export type SmashObservationKind = keyof typeof observationKinds;

/** An observation whose kind and data the rules understand. */
export type SmashObservation = {
  [K in SmashObservationKind]: { readonly kind: K; readonly at: number; readonly data: (typeof observationKinds)[K]["Type"] };
}[SmashObservationKind];

/**
 * Check an observation against the spec. Undefined for a kind the rules do
 * not know or data that does not fit: such an observation is skipped, never
 * an error, so a newer detector can send kinds an older server ignores.
 */
export const readObservation = (observation: Observation): SmashObservation | undefined => {
  if (!Object.hasOwn(observationKinds, observation.kind)) return undefined;
  const kind = observation.kind as SmashObservationKind;
  const data = Schema.decodeUnknownOption(observationKinds[kind] as Schema.Codec<unknown, unknown>)(observation.data);
  if (Option.isNone(data)) return undefined;
  return { kind, at: observation.at, data: data.value } as SmashObservation;
};

/**
 * For the kinds a detector can report twice in one instant (two players
 * losing a stock in the same frame), the port that tells them apart in the
 * idempotency key.
 */
export const observationKeyPart = (observation: Observation): string | undefined => {
  if (observation.kind !== "ko" && observation.kind !== "ko-credit") return undefined;
  const port = observation.data["port"];
  return typeof port === "number" ? String(port) : undefined;
};

/** Build an observation in the detector's JSON shape. For tests, the seed, and as documentation by example. */
export const observe = <K extends SmashObservationKind>(
  kind: K,
  at: number,
  data: (typeof observationKinds)[K]["Type"],
): Observation => ({ kind, at, data: data as Observation["data"] });
