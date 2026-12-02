/**
 * The rules: given what one detector run has recorded about a match so far
 * and one observation, which events result.
 *
 * Plain functions with no memory of their own. Everything they know is the
 * fold of the match's stream (`state.ts`), so they give the same answer on a
 * retry, after a restart, and for an observation that arrives late. What
 * each kind of observation does is told in `observations.ts`, next to the
 * kind's schema; this file is that text as code.
 *
 * A match one run found is in one of three states:
 *
 * - **pending**: the meters were seen but no "GO!" yet. Nothing shows it.
 * - **open**: started (`MatchStarted`), not ended.
 * - **ended** (`MatchEnded`).
 */
import {
  MatchEnded,
  MatchStarted,
  PlayerIdentified,
  eventDraft,
  type DetectedMatch,
  type DetectionInput,
  type Emission,
  type EventDraft,
  type Id,
  type MatchDetection,
} from "@smash-clips/core";
import { SAME_KO_SECONDS, modeOfPorts, placesFromKos } from "./derive.ts";
import { KO, KOCredited, PortRead, ResultsRead, StageRead } from "./events.ts";
import { matchName, slug, tidyName } from "./names.ts";
import { observationKeyPart, readObservation, type Meter, type ResultsPlayer } from "./observations.ts";
import { evolve, fallsOf, initialState, type ResultsPlayerState, type RunState, type SmashMatchState } from "./state.ts";

/** Every number the rules use, in seconds. */
export const TIMING = {
  /** A "GO!" this soon before a start this run already found is that same start. */
  sameStart: 8,
  /** Nothing ends a game sooner than this after its start, and a second "GO!" sooner than this is ignored. */
  minGame: 10,
  /** A "GO!" this long after the meters first appeared still starts that game. */
  goAfterHud: 20,
  /** Meters seen for this long with no "GO!": the game counts as started when they appeared. */
  startWithoutGo: 10,
  /** Meters followed by nothing for this long were not a game, unless a KO turns up after all. */
  pendingExpires: 60,
  /** A HUD this soon after a game ended is that game's, still on screen. */
  hudAfterEnd: 15,
  /** A KO or KO credit this long after the end still belongs to the game: the last stock goes as "GAME!" appears. */
  lateKo: 5,
  /** Meters that first show up later than this after the game was found are ignored. */
  rosterSettle: 20,
  /** A results screen this long after the end still belongs to the game. */
  resultsAfterEnd: 180,
  /** A stage read this soon before a game was found is that game's stage. */
  stageBefore: 10,
  /** Two runs that see a start within this of each other saw the same match. */
  sameStartAcrossRuns: 15,
} as const;

type Match = DetectedMatch<SmashMatchState>;

const emptyRun = (runId: string): RunState => ({ runId, ports: {}, kos: [], credits: [] });

/** The first meter for each port; a detector should not send two. */
const onePerPort = <T extends { readonly port: number }>(items: ReadonlyArray<T>): ReadonlyArray<T> => {
  const seen = new Set<number>();
  return items.filter((item) => (seen.has(item.port) ? false : (seen.add(item.port), true)));
};

/** JSON with every object's keys in order, so that two values that say the same compare equal however they were built. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, each: unknown) =>
    typeof each === "object" && each !== null && !Array.isArray(each)
      ? Object.fromEntries(Object.entries(each).sort(([a], [b]) => a.localeCompare(b)))
      : each,
  );

/** The players a run has already named, on a meter or on the results screen. */
const identified = (run: RunState): ReadonlySet<string> =>
  new Set(
    [...Object.values(run.ports), ...(run.results?.players ?? [])].flatMap((each) =>
      each.playerId === undefined ? [] : [each.playerId as string],
    ),
  );

/**
 * `MatchEnded.outcome`: the players by place, best first, when every player
 * is known and the places can be told (from the results screen, else from
 * the stocks lost). Undefined otherwise: the match simply records no winner.
 */
export const outcomeOf = (run: RunState): ReadonlyArray<ReadonlyArray<Id>> | undefined => {
  const ports = Object.values(run.ports);
  const results = run.results?.players;
  const entries: ReadonlyArray<{ readonly place: number | undefined; readonly playerId: Id | undefined }> =
    results !== undefined
      ? results.map((each) => ({ place: each.place, playerId: each.playerId ?? run.ports[String(each.port)]?.playerId }))
      : (() => {
          const teams = modeOfPorts(ports) === "2v2";
          const places = placesFromKos(
            ports.map((port) => ({ port: port.port, stocks: port.stocks, team: teams ? port.colour : undefined })),
            run.kos,
          );
          return ports.map((port) => ({ place: places?.[String(port.port)], playerId: port.playerId }));
        })();
  if (entries.length < 2 || entries.some((each) => each.place === undefined || each.playerId === undefined)) return undefined;
  const places = [...new Set(entries.map((each) => each.place!))].sort((a, b) => a - b);
  return places.map((place) => entries.filter((each) => each.place === place).map((each) => each.playerId!));
};

/**
 * The events being gathered for one match while one observation is applied.
 * Each event pushed is folded in at once, so a later step sees what an
 * earlier one decided.
 */
const workOn = (match: Match, input: DetectionInput<SmashMatchState>) => {
  const { runId, sessionId, feedId, knownNames } = input;
  let state = match.state;
  const events: Array<EventDraft> = [];
  const push = (draft: EventDraft) => {
    events.push(draft);
    state = evolve(state, { type: draft.definition.type, payload: draft.payload });
  };
  const run = (): RunState => state.runs[runId] ?? emptyRun(runId);

  const start = (at: number) => {
    if (run().startedAt !== undefined) return;
    const mode = modeOfPorts(Object.values(run().ports));
    push(eventDraft(MatchStarted, { matchId: match.matchId, sessionId, startedAt: at, ...(mode === undefined ? {} : { mode }), runId }));
  };

  /** A pending match whose "GO!" never came counts as started when its meters appeared. */
  const startIfDue = (at: number) => {
    if (run().startedAt === undefined && at - match.startedAt >= TIMING.startWithoutGo) start(match.startedAt);
  };

  const end = (at: number) => {
    const now = run();
    if (now.startedAt === undefined || now.endedAt !== undefined || !(at > now.startedAt)) return;
    const outcome = outcomeOf(now);
    push(eventDraft(MatchEnded, { endedAt: at, ...(outcome === undefined ? {} : { outcome }), runId }));
  };

  const identify = (playerId: Id | undefined, team: string | undefined, already: ReadonlySet<string>) => {
    if (playerId === undefined || already.has(playerId)) return;
    push(eventDraft(PlayerIdentified, { playerId, feedId, ...(team === undefined ? {} : { team }), runId }));
  };

  /** Record what the meters show that this run has not read yet. The first reading of each thing stays. */
  const readPorts = (meters: ReadonlyArray<Meter>, at: number) => {
    const known = run().ports;
    // Who is in the game is settled early. After that a meter that appears from nowhere is a misread.
    const rosterOpen = Object.keys(known).length < 2 ? meters.length >= 2 : at <= match.startedAt + TIMING.rosterSettle;
    const merged = new Map<number, { colour?: string | undefined }>();
    for (const port of Object.values(known)) merged.set(port.port, { colour: port.colour });
    for (const meter of meters) {
      if (merged.has(meter.port) ? merged.get(meter.port)!.colour === undefined : rosterOpen) {
        merged.set(meter.port, { colour: meter.colour });
      }
    }
    const teams = modeOfPorts([...merged.values()]) === "2v2";

    for (const meter of meters) {
      const before = run().ports[String(meter.port)];
      if (before === undefined && !rosterOpen) continue;
      const read: {
        port: number;
        colour?: Meter["colour"];
        name?: string;
        playerId?: Id;
        nameMatch?: "exact" | "fuzzy";
        character?: string;
        stocks?: number;
      } = { port: meter.port };
      let fresh = before === undefined;
      if (meter.colour !== undefined && before?.colour === undefined) {
        read.colour = meter.colour;
        fresh = true;
      }
      const character = meter.character === undefined ? "" : slug(meter.character);
      if (character !== "" && before?.character === undefined) {
        read.character = character;
        fresh = true;
      }
      if (meter.stocks !== undefined && before?.stocks === undefined) {
        // What the port started with: what it shows now plus what it has been seen to lose.
        const starting = meter.stocks + run().kos.filter((each) => each.port === meter.port && each.at <= at).length;
        if (starting > 0) {
          read.stocks = starting;
          fresh = true;
        }
      }
      let named: Id | undefined;
      const name = meter.name === undefined ? "" : tidyName(meter.name);
      if (name !== "") {
        const matched = matchName(name, knownNames);
        // A name is kept as first read, unless a later reading is one we can put a player to.
        if (before?.name === undefined || (before.playerId === undefined && matched !== undefined)) {
          read.name = name;
          if (matched !== undefined) {
            read.playerId = matched.playerId;
            read.nameMatch = matched.nameMatch;
            named = matched.playerId;
          }
          fresh = true;
        }
      }
      if (!fresh) continue;
      const already = identified(run());
      push(eventDraft(PortRead, { ...read, runId }));
      identify(named, teams ? (read.colour ?? before?.colour) : undefined, already);
    }
  };

  /** A meter showing fewer stocks than the KOs seen account for: the missing KOs, marked as inferred. */
  const inferKos = (meters: ReadonlyArray<Meter>, at: number) => {
    for (const meter of meters) {
      const port = run().ports[String(meter.port)];
      if (port?.stocks === undefined || meter.stocks === undefined) continue;
      const expected = port.stocks - fallsOf(run(), meter.port);
      for (let left = expected - 1; left >= meter.stocks && left >= 0; left--) {
        push(eventDraft(KO, { at, port: meter.port, stocksLeft: left, inferred: true, runId }));
      }
    }
  };

  const ko = (data: { readonly port: number; readonly stocks?: number; readonly percent?: number }, at: number) => {
    const now = run();
    const hasRoster = Object.keys(now.ports).length > 0;
    const port = now.ports[String(data.port)];
    if (hasRoster && port === undefined) return;
    if (now.kos.some((each) => each.port === data.port && Math.abs(each.at - at) < SAME_KO_SECONDS)) return;
    // A stock count read after this moment has already counted this KO (it arrived late).
    if (now.kos.some((each) => each.port === data.port && each.inferred === true && each.at >= at)) return;
    const falls = fallsOf(now, data.port);
    if (port?.stocks !== undefined && falls >= port.stocks) return;
    if (port === undefined) push(eventDraft(PortRead, { port: data.port, runId }));
    // What should be left after this KO, going by the KOs seen so far.
    const expected = port?.stocks === undefined ? undefined : port.stocks - falls - 1;
    const left = data.stocks === undefined ? expected : expected === undefined ? data.stocks : Math.min(data.stocks, expected);
    if (expected !== undefined && left !== undefined) {
      // Fewer left than that: KOs before this one went unseen.
      for (let missed = expected; missed > left; missed--) {
        push(eventDraft(KO, { at, port: data.port, stocksLeft: missed, inferred: true, runId }));
      }
    }
    push(
      eventDraft(KO, {
        at,
        port: data.port,
        ...(left === undefined ? {} : { stocksLeft: left }),
        ...(data.percent === undefined ? {} : { percent: data.percent }),
        runId,
      }),
    );
  };

  const credit = (data: { readonly port: number; readonly victimPort?: number }, at: number) => {
    const now = run();
    if (Object.keys(now.ports).length > 0 && now.ports[String(data.port)] === undefined) return;
    if (data.victimPort === data.port) return;
    if (now.credits.some((each) => each.byPort === data.port && Math.abs(each.at - at) < SAME_KO_SECONDS)) return;
    push(
      eventDraft(KOCredited, {
        at,
        byPort: data.port,
        ...(data.victimPort === undefined ? {} : { victimPort: data.victimPort }),
        runId,
      }),
    );
  };

  const stage = (id: string) => {
    if (run().stage === undefined) push(eventDraft(StageRead, { stage: id, runId }));
  };

  const results = (panels: ReadonlyArray<ResultsPlayer>, at: number) => {
    const players: ReadonlyArray<ResultsPlayerState> = onePerPort(panels).map((panel) => {
      const { name: rawName, character: rawCharacter, ...rest } = panel;
      const name = rawName === undefined ? "" : tidyName(rawName);
      const character = rawCharacter === undefined ? "" : slug(rawCharacter);
      const matched = name === "" ? undefined : matchName(name, knownNames);
      return {
        ...rest,
        ...(name === "" ? {} : { name }),
        ...(character === "" ? {} : { character }),
        ...(matched === undefined ? {} : { playerId: matched.playerId, nameMatch: matched.nameMatch }),
      };
    });
    const before = run().results;
    // The same reading again changes nothing; a different one replaces it.
    if (before !== undefined && canonical(before.players) === canonical(players)) return;
    const already = new Set(identified(run()));
    push(eventDraft(ResultsRead, { at, players, runId }));
    for (const player of players) {
      identify(player.playerId, player.team, already);
      if (player.playerId !== undefined) already.add(player.playerId);
    }
  };

  return { events, run, start, startIfDue, end, readPorts, inferKos, ko, credit, stage, results };
};

type Work = ReturnType<typeof workOn>;

/** The events one observation leads to. See `observations.ts` for the rules in words. */
export const decide = (input: DetectionInput<SmashMatchState>): ReadonlyArray<Emission> => {
  const observation = readObservation(input.observation);
  if (observation === undefined) return [];
  const { runId, current, next } = input;
  const at = observation.at;

  const run = current?.state.runs[runId];
  const status =
    current === undefined ? undefined : run?.startedAt === undefined ? "pending" : run.endedAt === undefined ? "open" : "ended";
  /** How long ago this run first saw the current match. */
  const sinceFound = current === undefined ? 0 : at - current.startedAt;
  /** Meters without a "GO!" that something can still build on. */
  const pendingAlive = status === "pending" && sinceFound <= TIMING.pendingExpires;
  /** The observation falls inside a game that has already been closed. */
  const insideEnded = status === "ended" && at <= run!.endedAt!;

  const onMatch = (match: Match, fill: (work: Work) => void): ReadonlyArray<Emission> => {
    const work = workOn(match, input);
    fill(work);
    return work.events.length === 0 ? [] : [{ _tag: "OnMatch", matchId: match.matchId, events: work.events }];
  };
  /** A match first seen now, or (the meters of a `hud` that says since when they were up) a little earlier. */
  const newMatch = (fill: (work: Work) => void, foundAt: number = at): Emission => ({
    _tag: "NewMatch",
    startedAt: foundAt,
    events: (matchId) => {
      const work = workOn({ matchId, startedAt: foundAt, state: initialState }, input);
      fill(work);
      return work.events;
    },
  });
  /** True when the current match can be ended now: open or pending, and long enough ago to have been a game. */
  const endable =
    (status === "open" && at - run!.startedAt! >= TIMING.minGame) || (pendingAlive && sinceFound >= TIMING.minGame);

  switch (observation.kind) {
    case "go": {
      if (current !== undefined && pendingAlive && sinceFound <= TIMING.goAfterHud) {
        return onMatch(current, (work) => work.start(at));
      }
      const out: Array<Emission> = [];
      if (current !== undefined && status === "open") {
        // The same start reported again, or too soon to be another game.
        if (at - run!.startedAt! < TIMING.minGame) return [];
        // A new game while the last is still open: its "GAME!" was missed.
        out.push(...onMatch(current, (work) => work.end(at)));
      }
      if (insideEnded) return [];
      if (next !== undefined && next.startedAt - at < TIMING.sameStart) {
        // The game was already found a moment later (by its meters, say). This is its start.
        if (next.state.runs[runId]?.startedAt === undefined) out.push(...onMatch(next, (work) => work.start(at)));
        return out;
      }
      out.push(newMatch((work) => work.start(at)));
      return out;
    }

    case "hud": {
      const meters = onePerPort(observation.data.meters);
      if (current !== undefined && (status === "open" || pendingAlive || insideEnded)) {
        return onMatch(current, (work) => {
          work.readPorts(meters, at);
          work.startIfDue(at);
          work.inferKos(meters, at);
        });
      }
      if (current !== undefined && status === "ended" && at - run!.endedAt! <= TIMING.lateKo) {
        // The HUD as "GAME!" left it: good for the last stock count, and for nothing else.
        return onMatch(current, (work) => work.inferKos(meters, run!.endedAt!));
      }
      if (status === "ended" && at - run!.endedAt! < TIMING.hudAfterEnd) return [];
      if (next !== undefined && next.startedAt - at < TIMING.sameStart) {
        return onMatch(next, (work) => work.readPorts(meters, at));
      }
      if (meters.length < 2) return [];
      // The meters were up before they could be read: the game is dated from when they appeared,
      // unless that reaches back into the game before.
      const since = observation.data.since;
      const foundAt =
        since !== undefined && since < at && at - since <= TIMING.goAfterHud && !(status === "ended" && since <= run!.endedAt!)
          ? since
          : at;
      return [newMatch((work) => work.readPorts(meters, at), foundAt)];
    }

    case "ko":
    case "ko-credit": {
      if (current === undefined) return [];
      // A KO is proof of a game, however long its meters have been pending.
      if (status === "pending" && sinceFound < TIMING.startWithoutGo) return [];
      if (status === "ended" && at > run!.endedAt! + TIMING.lateKo) return [];
      return onMatch(current, (work) => {
        work.startIfDue(at);
        if (observation.kind === "ko") work.ko(observation.data, at);
        else work.credit(observation.data, at);
      });
    }

    case "stage": {
      const id = slug(observation.data.stage);
      if (id === "") return [];
      const target =
        current !== undefined && (status === "open" || pendingAlive || insideEnded)
          ? current
          : next !== undefined && next.startedAt - at <= TIMING.stageBefore
            ? next
            : undefined;
      return target === undefined ? [] : onMatch(target, (work) => work.stage(id));
    }

    case "game-set": {
      const meters = onePerPort(observation.data.meters ?? []);
      if (current !== undefined && endable) {
        return onMatch(current, (work) => {
          work.startIfDue(at);
          // The stock counts as "GAME!" was called: KOs that went unseen are filled in before the placements.
          work.inferKos(meters, at);
          work.end(at);
        });
      }
      // The same end told again, with stock counts the first telling lacked.
      if (current !== undefined && status === "ended" && Math.abs(at - run!.endedAt!) <= TIMING.lateKo) {
        return onMatch(current, (work) => work.inferKos(meters, run!.endedAt!));
      }
      return [];
    }

    // Damage over time is not recorded (see `observations.ts`).
    case "percent":
      return [];

    case "screen":
      // Any screen but the game itself means the game is over, however it ended.
      return observation.data.state !== "in-game" && current !== undefined && endable
        ? onMatch(current, (work) => {
            work.startIfDue(at);
            work.end(at);
          })
        : [];

    case "results": {
      if (current === undefined) return [];
      if (status === "ended") {
        if (at < run!.endedAt! || at - run!.endedAt! > TIMING.resultsAfterEnd) return [];
        return onMatch(current, (work) => work.results(observation.data.players, at));
      }
      if (!endable) return [];
      return onMatch(current, (work) => {
        work.startIfDue(at);
        // Read first, so that the end can name the winner.
        work.results(observation.data.players, at);
        work.end(at);
      });
    }
  }
};

export const smashDetection: MatchDetection<SmashMatchState> = {
  initial: initialState,
  evolve,
  keyPart: observationKeyPart,
  sameStartSeconds: TIMING.sameStartAcrossRuns,
  decide,
};
