/**
 * What the Smash detector reports. THIS FILE IS THE ONE SPEC: the detector
 * (`crates/smash-detect`) writes exactly this, and the rules (`rules.ts`)
 * read exactly this. `crates/smash-detect/OBSERVATIONS.md` only points
 * here. The two were written apart and reconciled once the rules met a real
 * night's observations (DECISIONS.md D47 says what changed on each side).
 *
 * A detector watches one game feed and emits observations as plain JSON,
 * one per line, one per thing seen or heard:
 *
 *   { "kind": "ko", "at": 4394.8, "data": { "port": 1, "stocks": 2 } }
 *
 * - `kind` is one of the kinds below.
 * - `at` is when it happened, in seconds on the feed's own timeline: the
 *   moment of the thing itself, not the moment the detector became sure of
 *   it (a KO is reported about two seconds after it happened, a start or an
 *   end about three, each with the earlier time in `at`). Whoever passes the
 *   observation on adds the track's offset, the session id, the feed id and
 *   the run id (`live`, or one id per offline run).
 * - `data` is the kind's own data, described by the schemas in this file.
 *   Field names are camelCase. A thing that could not be read is left out;
 *   there is no `null` and no `"unknown"`.
 *
 * The detector never decides what is a match or who won. It says what is on
 * screen (or in the sound); the rules turn that into events. Every number
 * of seconds mentioned below is in `TIMING` in `rules.ts`.
 *
 * ## What today's detector sends, and what it does not
 *
 * Sent: `screen`, `go`, `game-set`, `hud` (twice a game), `ko`, `percent`,
 * `results` (placements only). Not sent by any detector yet, and kept here
 * because the rules and the pages already handle them: `stage`,
 * `ko-credit`, the detailed half of `results` (KOs, falls, self-destructs,
 * damage), a `hud` meter's `percent`, and more than three players. The live
 * pass (about one picture a second) does not send `percent`.
 *
 * ## Where each kind comes from
 *
 * `go` and `game-set` rest on the announcer's countdown and "GAME!" being
 * heard, on the splash being seen, or on both; `sources` says which, and
 * when both are there `at` is the sound's time (it is the finer one).
 * Everything else is read off the picture.
 *
 * ## What the rules expect of a detector
 *
 * - **Steady readings.** Report a value once it has held for a few frames.
 *   The rules keep no memory between observations except the events already
 *   recorded, so they cannot outvote a single wrong frame: for a meter's
 *   character, stock count and colour, and for the stage, the first reading
 *   in a game stays (the results screen and a person's fix can still
 *   override it). A stock count read too low becomes a KO that only a
 *   person can take away. Today's detector votes over the game's first
 *   eight seconds before it names anyone, and leaves out a label that did
 *   not win the vote; on the one night there is, the first reading and the
 *   whole game's vote agreed in all 30 games.
 * - **Report changes, not frames.** A `hud` every frame is harmless but
 *   pointless. Today's detector sends two a game: one eight seconds after
 *   the meters appeared, and one with the whole game's votes as it ends
 *   (`final: true`), which fills in whatever the first left out.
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
 * | The online arena's lobby       | `screen` `lobby` on entering                                  |
 * | Menus, character and stage     | `screen` `other` on entering (they are not told apart)        |
 * | select, loading, victory       |                                                               |
 * | In game: countdown and "GO!"   | `screen` `in-game` when the meters appear; `go` at "GO!";     |
 * |                                | `hud` once the meters have been read; `stage`                 |
 * | In game                        | `ko`, `ko-credit` and `percent` as they happen                |
 * | "GAME!"                        | the last `ko`, the final `hud`, `game-set`, `screen` `other`  |
 * | Results                        | `screen` `results`; `results` once the placements read        |
 *
 * ## How a game is found
 *
 * A `go` starts a game by itself, and with today's detector that is how
 * every game starts: its first `hud` comes eight seconds after the meters
 * appeared, the "GO!" about three and a half, so the `go` is first.
 *
 * When the `go` is missed, the meters do it: a `hud` with no game going on
 * makes a game **pending**, dated at the moment the meters appeared
 * (`since`, or the `hud`'s own time without one). The `go` that follows
 * within 20 seconds starts it, at the time of the `go`. If no `go` comes,
 * the next thing seen in it 10 seconds or more after the meters appeared
 * starts it at the time they appeared. Meters followed by nothing for a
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
 * `characters.ts` has the list for fighters, and the detector's portraits
 * are filed under the same ids (`r-o-b`, `mr-game-watch`). Names are sent as
 * read off the screen; the rules do the matching against known nicknames.
 * (Today's detector knows a nickname by a picture of its name plate, so it
 * can only send names it has a picture of: anyone else's meter has no
 * `name`, and the page asks "who is this?".)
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

/** How sure a reading is, 0 to 1: the share of the once-a-second readings that voted for it, times how well they matched. */
const Confidence = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

/** One damage meter as read from the HUD. Leave out whatever could not be read. */
export const Meter = Schema.Struct({
  port: Port,
  colour: Schema.optionalKey(MeterColour),
  /** The Switch nickname in the meter, as read (online play always shows it). */
  name: Schema.optionalKey(Text),
  /** For a person looking into a misread; the rules do not use it. */
  nameConfidence: Schema.optionalKey(Confidence),
  /** The fighter's id, from the portrait. */
  character: Schema.optionalKey(Text),
  /** As `nameConfidence`. */
  characterConfidence: Schema.optionalKey(Confidence),
  /** Stock icons showing. */
  stocks: Schema.optionalKey(Count),
  /** The damage percent. Noisy; the rules only pass it on with a KO. */
  percent: Schema.optionalKey(Percent),
});
export type Meter = typeof Meter.Type;

/**
 * What a `go` or a `game-set` rests on. All of it is evidence for a person
 * (and for measuring the detector); the rules read none of it.
 */
const heardOrSeen = {
  /** `sound`, `picture`, or both. */
  sources: Schema.optionalKey(Schema.Array(Schema.Literals(["sound", "picture"]))),
  /** When the call was heard (to 20 ms), and how well it matched, 0 to 1. */
  soundAt: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  soundScore: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  /** The first frame with the splash, and its best match. */
  pictureAt: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  pictureScore: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
} as const;

/**
 * `go`: "GO!", seen or heard. The game starts here.
 *
 * - With meters pending for at most 20 seconds, it starts that game.
 * - A second `go` within 10 seconds of a start is ignored.
 * - A `go` later than that while a game is still open means its "GAME!" was
 *   missed: that game ends here and a new one starts.
 * - A `go` timed inside a game that has already ended is ignored.
 */
export const Go = Schema.Struct({ ...heardOrSeen });

/**
 * `game-set`: "GAME!", seen or heard. The game ends here.
 *
 * Ignored when no game is open, or less than 10 seconds after the start.
 * When every player is known and the stocks lost say who is left standing,
 * the end records the placements; otherwise it records no winner.
 *
 * `meters` is each meter's stock count as "GAME!" was called (only `port`
 * and `stocks` are read). A count lower than the KOs seen account for
 * becomes the missing KOs, marked `inferred` and timed at the end, before
 * the placements are worked out: so a KO the detector missed (the live pass
 * misses some) still leaves the right player standing.
 */
export const GameSet = Schema.Struct({
  ...heardOrSeen,
  meters: Schema.optionalKey(Schema.Array(Meter).check(Schema.isMaxLength(8))),
});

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
  /** True for the reading sent as the game ends, with the whole game's votes. The rules treat it like any other. */
  final: Schema.optionalKey(Schema.Boolean),
  /** When the meters first appeared, on the feed's timeline. A game the meters start is dated here. */
  since: Schema.optionalKey(Schema.Finite),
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
 * `ko`: this port lost a stock (its stock icon went and stayed gone).
 *
 * `at` is the first frame the icon was gone; the stock that ends a game is
 * dated at the "GAME!" call. Two stocks lost in one go are two observations
 * with the same `at` and different `stocks`.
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
  /** How many frames read these placements, of how many frames read at all, and the weakest digit's match. Evidence; not used by the rules. */
  frames: Schema.optionalKey(Schema.Int),
  framesRead: Schema.optionalKey(Schema.Int),
  score: Schema.optionalKey(Schema.Finite),
});

/**
 * `percent`: a port's damage number changed. `percent` is the whole part of
 * the number.
 *
 * The rules record nothing for it: no page shows damage over time yet, and
 * a night has about two thousand of them. It is in the spec so that the
 * detector's output is one vocabulary; whoever passes observations on may
 * leave it out (`recordedKinds`).
 */
export const PercentChange = Schema.Struct({ port: Port, percent: Percent });

/**
 * The kinds of screen the detector tells apart, as it enters each:
 * `in-game` (the HUD is up; dated at its first frame, about 3.5 s before
 * "GO!"), `results` (the placement digits are up), `lobby` (the online
 * arena's lobby), `other` (anything else: menus, character select, loading,
 * the victory animation).
 */
export const ScreenState = Schema.Literals(["in-game", "results", "lobby", "other"]);

/**
 * `screen`: the screen changed.
 *
 * Only used as a fallback: any state other than `in-game` ends a game that
 * is still open and at least 10 seconds old (a missed "GAME!", or a game
 * quit from the pause menu). The HUD disappearing for a moment is not a
 * state (it also vanishes during some attacks); the detector sends `other`
 * with `reason: "hud-lost"` only once it has been gone for 30 seconds, dated
 * at the last frame that had it.
 */
export const Screen = Schema.Struct({
  state: ScreenState,
  /** With `in-game`: how many damage meters. */
  players: Schema.optionalKey(Count),
  /** With `other`: `hud-lost` when a game ended without a "GAME!". */
  reason: Schema.optionalKey(Text),
});

/** Every kind, with its data. */
export const observationKinds = {
  go: Go,
  "game-set": GameSet,
  hud: Hud,
  stage: Stage,
  ko: Ko,
  "ko-credit": KoCredit,
  percent: PercentChange,
  results: Results,
  screen: Screen,
} as const;

/**
 * The kinds the rules can make an event of. A sender may drop the others
 * (today only `percent`) before `Detection.observe`: they would be checked
 * and ignored one by one.
 */
export const recordedKinds: ReadonlyArray<string> = ["go", "game-set", "hud", "stage", "ko", "ko-credit", "results", "screen"];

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
