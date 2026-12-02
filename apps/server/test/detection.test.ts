/**
 * The detector's entry point (`Detection`) on an in-memory log: what it
 * writes, that repeats and retries are harmless, that two writers do not
 * trip each other up, and that a half-applied batch is finished by sending
 * it again.
 */
import { makeMemoryDetection, newId, type Id, type KnownPlayer, type Observation, type StoredEvent } from "@smash-clips/core";
import {
  FIGHTERS,
  fold,
  gameObservations,
  matchView,
  observe,
  peopleOf,
  playOut,
  seededRandom,
  smashDetection,
  smashModule,
  type SmashMatch,
  type SyntheticGame,
} from "@smash-clips/module-smash";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import { DetectionDirect } from "../src/detection/index.ts";
import { MatchCommandsDirect, SessionCommandsDirect } from "../src/domain/index.ts";
import { ModulesLive } from "../src/modules/index.ts";
import { MatchCommands, SessionCommands } from "../src/services/Commands.ts";
import { Detection } from "../src/services/Detection.ts";
import { EventStore, EventStoreError, type EventStoreShape } from "../src/services/EventStore.ts";
import { PlayerDirectory } from "../src/services/PlayerDirectory.ts";
import { makeEventStoreMemory } from "../src/testing/EventStoreMemory.ts";

const shelly: KnownPlayer = { id: newId(), displayName: "Shelly", onlineNames: [{ name: "shelly", moduleId: "smash" }] };
const szunami: KnownPlayer = { id: newId(), displayName: "Szunami", onlineNames: [{ name: "szunami", moduleId: "smash" }] };
const people = peopleOf([shelly, szunami]);
const feedId = newId();

/** `failAppend` is asked before every append; true makes that one fail as if the database had dropped out. */
const stack = (failAppend: () => boolean = () => false) => {
  const store = Layer.effect(
    EventStore,
    Effect.map(makeEventStoreMemory, (memory): EventStoreShape => ({
      ...memory,
      append: (stream, version, events) =>
        failAppend() ? Effect.fail(new EventStoreError({ message: "the database went away" })) : memory.append(stream, version, events),
    })),
  );
  return Layer.mergeAll(DetectionDirect, SessionCommandsDirect, MatchCommandsDirect).pipe(
    Layer.provideMerge(
      Layer.mergeAll(store, ModulesLive([smashModule]), Layer.succeed(PlayerDirectory, { list: Effect.succeed([shelly, szunami]) })),
    ),
  );
};

const run = <A, E>(effect: Effect.Effect<A, E, Detection | SessionCommands | MatchCommands | EventStore>, layer = stack()) =>
  Effect.runPromise(Effect.provide(effect, layer));

const startSession = (moduleId?: string) =>
  Effect.gen(function* () {
    const sessions = yield* SessionCommands;
    const sessionId = newId();
    yield* sessions.start(
      { sessionId, title: "Friday", startedAt: new Date("2026-11-27T20:00:00Z"), ...(moduleId === undefined ? {} : { moduleId }) },
      { cause: { _tag: "System" } },
    );
    return sessionId;
  });

const allEvents = Effect.gen(function* () {
  const store = yield* EventStore;
  return yield* store.readAll({ after: 0, limit: 100_000 });
});

/** Every match of a session as shown, in order of start, from the log itself. */
const views = (events: ReadonlyArray<StoredEvent>): ReadonlyArray<SmashMatch> => {
  const streams = new Map<string, Array<StoredEvent>>();
  for (const event of events) {
    if (event.streamId.startsWith("match/")) streams.set(event.streamId, [...(streams.get(event.streamId) ?? []), event]);
  }
  return [...streams.values()]
    .flatMap((stream) => {
      const view = matchView(fold(stream), people);
      return view === undefined ? [] : [view];
    })
    .sort((a, b) => a.startedAt - b.startedAt);
};

const duel = (start: number, overrides: Partial<SyntheticGame> = {}): SyntheticGame => ({
  start,
  end: start + 95,
  stage: "Battlefield",
  stocks: 2,
  players: [
    { port: 1, name: "shelly", character: "Roy" },
    { port: 2, name: "szunami", character: "Mii Brawler" },
  ],
  kos: [
    { at: start + 30, port: 2, by: 1 },
    { at: start + 61, port: 1, by: 2 },
    { at: start + 94.5, port: 2, by: 1 },
  ],
  ...overrides,
});

const batch = (sessionId: Id, observations: ReadonlyArray<Observation>, runId = "live") => ({
  sessionId,
  feedId,
  runId,
  moduleId: "smash",
  observations,
});

describe("observe", () => {
  it("turns a game into events on the session's detection stream and the match's own, stamped with run and key", () =>
    run(
      Effect.gen(function* () {
        const detection = yield* Detection;
        const sessionId = yield* startSession("smash");
        const observations = gameObservations(duel(100));
        const result = yield* detection.observe(batch(sessionId, observations));
        const events = (yield* allEvents).filter((event) => !event.streamId.startsWith("session/"));

        const [found, ...rest] = events;
        expect(found).toMatchObject({ streamId: `detection/${sessionId}`, type: "MatchDetected", payload: { runId: "live", feedId, startedAt: 97 } });
        const matchId = (found!.payload as { matchId: Id }).matchId;
        expect(new Set(rest.map((event) => event.streamId))).toEqual(new Set([`match/${matchId}`]));
        expect(result).toMatchObject({ events: events.length, matchIds: [matchId] });
        expect(result.applied + result.ignored).toBe(observations.length);
        for (const event of events) {
          expect(event.meta.cause).toEqual({ _tag: "DetectorRun", runId: "live" });
          expect(event.meta.idempotencyKey).toMatch(new RegExp(`^live:${feedId}:\\d+\\.\\d{3}:[a-z-]+(:\\d)?$`));
        }
        const go = rest.find((event) => event.type === "MatchStarted")!;
        expect(go.meta.idempotencyKey).toBe(`live:${feedId}:100.000:go`);
        expect(views(yield* allEvents)).toMatchObject([{ id: matchId, startedAt: 100, endedAt: 195, mode: "1v1" }]);
      }),
    ));

  it("writes exactly what the rules decide: the same events as the in-memory detection", () =>
    run(
      Effect.gen(function* () {
        const detection = yield* Detection;
        const sessionId = yield* startSession("smash");
        const random = seededRandom(11);
        const games = [0, 1, 2].map((index) =>
          playOut(
            {
              start: 60 + index * 400,
              length: 200,
              winner: 1 + (index % 2),
              stocks: 3,
              players: ["shelly", "szunami", "stranger"].slice(0, 2 + (index % 2)).map((name, port) => ({ port: port + 1, name, character: FIGHTERS[port * 7 + index]! })),
            },
            random,
          ),
        );
        const observations = games.flatMap(gameObservations);
        // In five batches, as a detector would send them.
        for (let index = 0; index < observations.length; index += 40) {
          yield* detection.observe(batch(sessionId, observations.slice(index, index + 40)));
        }
        const memory = makeMemoryDetection(smashDetection, { sessionId, makeId: newId });
        memory.observe({ runId: "live", feedId, observations, knownNames: people.names });

        const strip = (payload: unknown) => JSON.parse(JSON.stringify(payload, (key, value) => (key === "matchId" ? "…" : value)));
        const written = (yield* allEvents).filter((event) => !event.streamId.startsWith("session/"));
        expect(written.map((event) => [event.type, strip(event.payload)])).toEqual(
          memory.events().map((event) => [event.type, strip(event.payload)]),
        );
      }),
    ));

  it("adds the feed's offset: observations are on the feed's own timeline", () =>
    run(
      Effect.gen(function* () {
        const detection = yield* Detection;
        const sessionId = yield* startSession("smash");
        yield* detection.observe({ ...batch(sessionId, gameObservations(duel(100))), offsetSeconds: 3600.5 });
        expect(views(yield* allEvents)).toMatchObject([{ startedAt: 3700.5, endedAt: 3795.5 }]);
        // A moment before the session began cannot be recorded, and is passed over.
        const early = yield* detection.observe({ ...batch(sessionId, [observe("go", 10, {})]), offsetSeconds: -60 });
        expect(early).toMatchObject({ applied: 0, ignored: 1, events: 0 });
      }),
    ));

  it("makes a session with no module a night of this game, and refuses what it cannot take", () =>
    run(
      Effect.gen(function* () {
        const detection = yield* Detection;
        const plain = yield* startSession();
        yield* detection.observe(batch(plain, [observe("go", 5, {})]));
        const session = (yield* allEvents).filter((event) => event.streamId === `session/${plain}`);
        expect(session.map((event) => [event.type, event.payload])).toContainEqual(["SessionModuleSet", { moduleId: "smash" }]);
        // Once is enough.
        yield* detection.observe(batch(plain, [observe("go", 500, {})]));
        expect((yield* allEvents).filter((event) => event.type === "SessionModuleSet")).toHaveLength(1);

        const flip = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.flip(effect);
        expect(yield* flip(detection.observe(batch(newId(), [observe("go", 5, {})])))).toMatchObject({ _tag: "NotFound", kind: "session" });
        const other = yield* startSession("factorio");
        expect(yield* flip(detection.observe(batch(other, [observe("go", 5, {})])))).toMatchObject({ _tag: "Rejected" });
        expect(yield* flip(detection.observe({ ...batch(plain, []), moduleId: "chess" }))).toMatchObject({
          _tag: "Rejected",
          reason: 'the module "chess" has no rules for observations',
        });
      }),
    ));
});

describe("repeats, retries and two writers", () => {
  it("the same batch again writes nothing", () =>
    run(
      Effect.gen(function* () {
        const detection = yield* Detection;
        const store = yield* EventStore;
        const sessionId = yield* startSession("smash");
        const observations = [...gameObservations(duel(100)), ...gameObservations(duel(400))];
        yield* detection.observe(batch(sessionId, observations));
        const head = yield* store.head;
        expect(yield* detection.observe(batch(sessionId, observations))).toMatchObject({ applied: 0, events: 0, matchIds: [] });
        expect(yield* store.head).toBe(head);
      }),
    ));

  it("a batch that failed half way is finished by sending it again, wherever it stopped", async () => {
    const observations = [...gameObservations(duel(100)), ...gameObservations(duel(400))];
    const clean = await run(
      Effect.gen(function* () {
        const detection = yield* Detection;
        const sessionId = yield* startSession("smash");
        yield* detection.observe(batch(sessionId, observations));
        return views(yield* allEvents);
      }),
    );
    const facts = (matches: ReadonlyArray<SmashMatch>) => matches.map(({ id: _id, sessionId: _session, ...rest }) => rest);
    // Fail the 2nd append, the 3rd, … one run each. (The first starts the session.) A clean
    // batch makes 24 appends, so the last few runs fail nothing.
    const lastAppend = 25;
    for (let failAt = 2; failAt <= lastAppend + 3; failAt += 1) {
      let appends = 0;
      const layer = stack(() => ++appends === failAt);
      const result = await run(
        Effect.gen(function* () {
          const detection = yield* Detection;
          const sessionId = yield* startSession("smash");
          const first = yield* Effect.result(detection.observe(batch(sessionId, observations)));
          const again = yield* detection.observe(batch(sessionId, observations));
          // And once everything is in, a further repeat does not even try to write.
          const before = appends;
          yield* detection.observe(batch(sessionId, observations));
          return { failed: first._tag === "Failure", again, views: views(yield* allEvents), tried: appends - before };
        }),
        layer,
      );
      expect(result.failed, `failing append ${failAt}`).toBe(failAt <= lastAppend);
      expect(result.tried, `failing append ${failAt}`).toBe(0);
      expect(facts(result.views), `failing append ${failAt}`).toEqual(facts(clean));
    }
  });

  it("two senders of the same run at once end up with one copy of everything", () =>
    run(
      Effect.gen(function* () {
        const detection = yield* Detection;
        const sessionId = yield* startSession("smash");
        const observations = [...gameObservations(duel(100)), ...gameObservations(duel(400))];
        yield* Effect.all(
          [detection.observe(batch(sessionId, observations)), detection.observe(batch(sessionId, observations)), detection.observe(batch(sessionId, observations.slice(20)))],
          { concurrency: "unbounded" },
        );
        const events = yield* allEvents;
        expect(events.filter((event) => event.type === "MatchDetected")).toHaveLength(2);
        expect(events.filter((event) => event.type === "MatchStarted")).toHaveLength(2);
        expect(views(events).map((match) => match.kos.length)).toEqual([3, 3]);
      }),
    ));
});

describe("supersede and correct", () => {
  it("an offline run replaces the live one: ids kept, the live-only match gone, the correction still there", () =>
    run(
      Effect.gen(function* () {
        const detection = yield* Detection;
        const matches = yield* MatchCommands;
        const sessionId = yield* startSession("smash");
        yield* detection.observe(batch(sessionId, [...gameObservations(duel(100)), observe("go", 600, {}), observe("game-set", 640, {})]));
        const [first, ghost] = views(yield* allEvents);
        expect(ghost).toMatchObject({ startedAt: 600 });

        yield* detection.correct(first!.id, { userId: "user-1", fields: { "smash/stage": "smashville" } });
        const corrected = (yield* allEvents).at(-1)!;
        expect(corrected).toMatchObject({ streamId: `match/${first!.id}`, type: "MatchCorrected", meta: { cause: { _tag: "User", userId: "user-1" } } });
        expect(yield* Effect.flip(detection.correct(newId(), { userId: "u", fields: { deleted: true } }))).toMatchObject({ _tag: "NotFound" });
        expect(yield* Effect.flip(detection.correct(first!.id, { userId: "u", fields: {} }))).toMatchObject({ _tag: "Rejected" });
        // The live room's own commands still work on a stream that has a module's events in it.
        expect(yield* Effect.flip(matches.end(first!.id, { endedAt: 300 }, { cause: { _tag: "System" } }))).toMatchObject({
          _tag: "Rejected",
          reason: "the match has already ended",
        });

        // The offline run starts two seconds off and sees no ghost.
        yield* detection.observe(batch(sessionId, gameObservations(duel(102)), "offline-1"));
        expect(views(yield* allEvents)).toHaveLength(2);
        expect(yield* detection.supersede({ sessionId, runId: "offline-1" })).toEqual({ supersededRunIds: ["live"] });

        const after = views(yield* allEvents);
        expect(after).toMatchObject([{ id: first!.id, startedAt: 102, runId: "offline-1", stage: "smashville", corrected: true }]);
        const superseded = (yield* allEvents).filter((event) => event.type === "DetectionRunSuperseded");
        expect(superseded.map((event) => event.streamId).sort()).toEqual(
          [`detection/${sessionId}`, `match/${first!.id}`, `match/${ghost!.id}`].sort(),
        );
        expect(superseded.every((event) => event.meta.idempotencyKey === "supersede:offline-1")).toBe(true);

        // Asking again changes nothing, and nothing more is taken from the replaced run.
        const store = yield* EventStore;
        const head = yield* store.head;
        expect(yield* detection.supersede({ sessionId, runId: "offline-1" })).toEqual({ supersededRunIds: [] });
        expect(yield* store.head).toBe(head);
        expect(yield* Effect.flip(detection.observe(batch(sessionId, [observe("go", 900, {})])))).toMatchObject({
          _tag: "Rejected",
          reason: 'the run "live" was superseded; nothing more is accepted from it',
        });
        expect(yield* Effect.flip(detection.supersede({ sessionId: newId(), runId: "x" }))).toMatchObject({ _tag: "NotFound" });
      }),
    ));

  it("a supersession that stopped half way is finished by asking again", async () => {
    for (const failAt of [1, 2, 3]) {
      let armed = false;
      let appends = 0;
      const layer = stack(() => armed && ++appends === failAt);
      await run(
        Effect.gen(function* () {
          const detection = yield* Detection;
          const sessionId = yield* startSession("smash");
          yield* detection.observe(batch(sessionId, [...gameObservations(duel(100)), ...gameObservations(duel(400))]));
          yield* detection.observe(batch(sessionId, gameObservations(duel(100)), "offline-1"));
          armed = true;
          expect((yield* Effect.result(detection.supersede({ sessionId, runId: "offline-1" })))._tag).toBe("Failure");
          yield* detection.supersede({ sessionId, runId: "offline-1" });
          const events = yield* allEvents;
          expect(events.filter((event) => event.type === "DetectionRunSuperseded"), `failing append ${failAt}`).toHaveLength(3);
          expect(views(events).map((match) => match.runId)).toEqual(["offline-1"]);
        }),
        layer,
      );
    }
  });
});
