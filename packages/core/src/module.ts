/**
 * The game-module interface.
 *
 * The core knows nothing about any particular game. Everything game-specific
 * comes from a module; a session with no module still works (room, feeds,
 * recording, markers, manual clips).
 *
 * It holds only the parts something already uses: identity, feeds, events,
 * highlights, and (since the Smash module) the rules that turn a detector's
 * observations into events. Entities of a module's own and infrastructure
 * are added when a module needs them, and the interface is not called stable
 * until a second game fits.
 */
import * as Schema from "effect/Schema";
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

/** A player as a module may need to know them: who they are and what they are called in games. */
export interface KnownPlayer {
  readonly id: Id;
  readonly displayName: string;
  /** The login that owns the player. A guest's player has none. */
  readonly userId?: string | undefined;
  readonly onlineNames: ReadonlyArray<{ readonly name: string; readonly moduleId: string }>;
  /** Set when this player turned out to be another one, who now holds their names and games. */
  readonly mergedInto?: Id | undefined;
}

/** What a module may look at besides its events when it names highlights. */
export interface HighlightContext {
  readonly tracks: ReadonlyArray<AssembledTrack>;
  readonly players: ReadonlyArray<KnownPlayer>;
}

/**
 * One thing a detector saw: `{ "kind": "go", "at": 132.4, "data": {} }`.
 *
 * `kind` and `data` are the module's own vocabulary. A detector reports `at`
 * in seconds on its feed's own timeline; whoever passes the observation on
 * adds the track's offset, and from there on (in the rules and in every
 * event) `at` is in seconds on the session's timeline.
 */
export const Observation = Schema.Struct({
  kind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  at: Schema.Finite,
  data: Schema.Record(Schema.String, Schema.Json),
});
export type Observation = typeof Observation.Type;

/**
 * The idempotency key of an observation: run id + feed + timestamp + kind
 * (DESIGN.md "Ids, detector runs and duplicates"). `part` tells apart two
 * observations of one kind in the same instant, e.g. two players losing a
 * stock in one frame.
 */
export const observationKey = (runId: string, feedId: string, observation: Observation, part?: string): string =>
  `${runId}:${feedId}:${observation.at.toFixed(3)}:${observation.kind}${part === undefined ? "" : `:${part}`}`;

/** An event the rules want recorded, not yet checked against its schema. */
export interface EventDraft {
  readonly definition: EventDefinition;
  readonly payload: unknown;
}

/** A draft whose payload is checked by the compiler against the event's definition. */
export const eventDraft = <Payload>(definition: EventDefinition<string, Payload>, payload: Payload): EventDraft => ({
  definition,
  payload,
});

/** A match one detector run found, as the rules see it. */
export interface DetectedMatch<State> {
  readonly matchId: Id;
  /** Where this run saw it start, in seconds on the session's timeline. */
  readonly startedAt: number;
  /** The match's stream so far, folded with `MatchDetection.evolve`. */
  readonly state: State;
}

export interface DetectionInput<State> {
  readonly observation: Observation;
  readonly sessionId: Id;
  readonly runId: string;
  readonly feedId: Id;
  /** The start of every match this run has found on this feed, ascending. */
  readonly starts: ReadonlyArray<number>;
  /** The match this run found that started last at or before the observation. */
  readonly current?: DetectedMatch<State> | undefined;
  /** The match this run found that starts first after the observation: for one that arrives late or a touch early. */
  readonly next?: DetectedMatch<State> | undefined;
  /** In-game names already linked to players, for this module. */
  readonly knownNames: ReadonlyArray<{ readonly name: string; readonly playerId: Id }>;
}

/** What an observation leads to: events on a match this run already found, or a newly found match. */
export type Emission =
  | { readonly _tag: "OnMatch"; readonly matchId: Id; readonly events: ReadonlyArray<EventDraft> }
  | {
      readonly _tag: "NewMatch";
      readonly startedAt: number;
      /** The match's id is chosen by the caller: a new one, or the id an earlier run gave the same match. */
      readonly events: (matchId: Id) => ReadonlyArray<EventDraft>;
    };

/**
 * A module's rules for turning observations into events. Plain functions:
 * the server reads the streams, calls these, and appends what they return.
 */
export interface MatchDetection<State = any> {
  /** The fold of one match's stream: every run's events and every correction. */
  readonly initial: State;
  readonly evolve: (state: State, event: { readonly type: string; readonly payload: unknown }) => State;
  /** The `part` of an observation's idempotency key (see `observationKey`), when its kind needs one. */
  readonly keyPart?: (observation: Observation) => string | undefined;
  /** Two runs that see a match start within this many seconds of each other saw the same match. */
  readonly sameStartSeconds: number;
  /** The events one observation leads to. Returns nothing for an observation that changes nothing. */
  readonly decide: (input: DetectionInput<State>) => ReadonlyArray<Emission>;
}

/**
 * How a module's detector program is called (DECISIONS.md D47). The program
 * is installed beside the server and found by a setting (`DETECTORS`); this
 * says what to give it. Plain data and functions: nothing here runs.
 *
 * A detector program prints one observation per line as JSON
 * (`{ "kind", "at", "data" }`) on standard output, says what goes wrong on
 * standard error, and exits 0 when it has seen everything.
 */
export interface DetectorDescription {
  /**
   * The arguments for a whole recording. `picture` is the game feed's file
   * (a path or a link). `sound`, when the feed's sound is a file of its own,
   * is that file and where it starts on the picture's timeline, in seconds.
   * Observations' `at` are on the picture's timeline.
   */
  readonly offlineArgs: (input: {
    readonly picture: string;
    readonly sound?: { readonly file: string; readonly offsetSeconds: number };
  }) => ReadonlyArray<string>;
  /**
   * The arguments for watching a feed while it is live. The program reads
   * the decoded feed on standard input as the stream of records that
   * `packages/vision/live/decode.py` writes (pictures of `livePicture`'s
   * size, sound as 16 kHz mono) and prints each observation as soon as it
   * is sure of it. It exits 0 at the end of its input.
   */
  readonly liveArgs: (input: { readonly picturesPerSecond: number }) => ReadonlyArray<string>;
  /** The pictures a live run wants: their size, and about how many a second (the feed's keyframes). */
  readonly livePicture: { readonly width: number; readonly height: number; readonly perSecond: number };
  /** The kinds worth passing to `Detection.observe`; the rest are dropped by the sender. All, when absent. */
  readonly recordedKinds?: ReadonlyArray<string>;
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
  /**
   * Moments worth a one-click clip, from the events on a session's matches
   * (every run's, and corrections; the module sorts out which count).
   */
  readonly highlights: (events: ReadonlyArray<DecodedEvent>, context?: HighlightContext) => ReadonlyArray<Highlight>;
  /** How a detector's observations become events. Absent for a module with no detector. */
  readonly detection?: MatchDetection;
  /** How its detector program is called. Absent: nobody watches this game's feeds. */
  readonly detector?: DetectorDescription;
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
