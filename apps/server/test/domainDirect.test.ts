/**
 * The command services run directly on the in-memory event store: what ends
 * up in the log, how retries behave, and what happens when two writers meet
 * on one stream.
 */
import { coreEvents, MarkerAdded, newId, SessionEnded, timestamp, type AssembledTrack, type Id } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import { ClipCommandsDirect, PlayerCommandsDirect, SessionCommandsDirect } from "../src/domain/Direct.ts";
import { MAX_ATTEMPTS } from "../src/domain/execute.ts";
import { ClipCommands, PlayerCommands, SessionCommands } from "../src/services/Commands.ts";
import { EventStore, VersionConflict, type EventStoreShape } from "../src/services/EventStore.ts";
import { makeEventStoreMemory } from "../src/testing/EventStoreMemory.ts";

type Services = SessionCommands | ClipCommands | PlayerCommands | EventStore;

const commandsOn = (store: Layer.Layer<EventStore>): Layer.Layer<Services> =>
  Layer.mergeAll(SessionCommandsDirect, ClipCommandsDirect, PlayerCommandsDirect).pipe(Layer.provideMerge(store));

/** A memory store with some operations replaced, to stage what another writer would do. */
const storeWith = (change: (inner: EventStoreShape) => Partial<EventStoreShape>): Layer.Layer<EventStore> =>
  Layer.effect(
    EventStore,
    Effect.map(makeEventStoreMemory, (inner) => ({ ...inner, ...change(inner) })),
  );

/** Each call gets a fresh, empty store. */
const run = <A, E>(effect: Effect.Effect<A, E, Services>, store: Layer.Layer<EventStore> = storeWith(() => ({}))) =>
  Effect.runPromise(effect.pipe(Effect.provide(commandsOn(store))));

const user = { _tag: "User", userId: "user-1" } as const;
const system = { _tag: "System" } as const;
const t0 = new Date("2026-11-30T20:00:00.000Z");

const startSession = (sessionId: Id, idempotencyKey?: string) =>
  Effect.gen(function* () {
    const sessions = yield* SessionCommands;
    yield* sessions.start({ sessionId, title: "Game night", startedAt: t0 }, { cause: user, ...(idempotencyKey ? { idempotencyKey } : {}) });
  });

const readStream = (stream: string) =>
  Effect.gen(function* () {
    const store = yield* EventStore;
    return yield* store.readStream(stream);
  });

const assembledTrack = (trackId: Id): AssembledTrack => ({
  trackId,
  kind: "game",
  label: "Game",
  offset: 0,
  original: `original/${trackId}.mp4`,
  hasAudio: true,
});

describe("session commands on the event store", () => {
  it("records a whole session in its own stream, in order, with the caller's cause and key", () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        const trackId = newId();
        yield* sessions.start({ sessionId, title: "Game night", startedAt: t0, moduleId: "smash" }, { cause: user, idempotencyKey: "k-start" });
        yield* sessions.recordTrack(
          sessionId,
          { trackId, kind: "game", label: "Game", startedAt: t0, endedAt: new Date(t0.getTime() + 60_000), file: "a.mp4", mimeType: "video/mp4" },
          { cause: { _tag: "Workflow", executionId: "wf-1" } },
        );
        const markerId = yield* sessions.addMarker(sessionId, { at: 12, label: "Clip that!", source: "user" }, { cause: user });
        yield* sessions.end(sessionId, { endedAt: new Date(t0.getTime() + 60_000) }, { cause: user });
        yield* sessions.assemble(sessionId, { duration: 60, referenceTrackId: trackId, tracks: [assembledTrack(trackId)] }, { cause: system });
        yield* sessions.rename(sessionId, { title: "Finals" }, { cause: user });
        yield* sessions.delete(sessionId, { cause: user });

        const events = yield* readStream(`session/${sessionId}`);
        expect(events.map((e) => e.type)).toEqual([
          "SessionStarted",
          "TrackRecorded",
          "MarkerAdded",
          "SessionEnded",
          "SessionAssembled",
          "SessionRenamed",
          "SessionDeleted",
        ]);
        expect(events.map((e) => e.version)).toEqual([1, 2, 3, 4, 5, 6, 7]);
        expect(events[0]!.payload).toEqual({ sessionId, title: "Game night", startedAt: "2026-11-30T20:00:00.000Z", moduleId: "smash" });
        expect(events[0]!.meta).toEqual({ schemaVersion: 1, cause: user, idempotencyKey: "k-start" });
        // No key given: none stored.
        expect(events[1]!.meta).toEqual({ schemaVersion: 1, cause: { _tag: "Workflow", executionId: "wf-1" } });
        expect(events[2]!.payload).toEqual({ markerId, at: 12, label: "Clip that!", source: "user" });
        expect(events[4]!.meta.cause).toEqual(system);
        // Nothing leaked into another stream.
        const store = yield* EventStore;
        expect((yield* store.readAll({ after: 0, limit: 100 })).length).toBe(7);
      }),
    ));

  it("rejects starting an existing session, but lets a retry with the same key through without writing", () =>
    run(
      Effect.gen(function* () {
        const sessionId = newId();
        yield* startSession(sessionId, "k1");
        yield* startSession(sessionId, "k1");
        expect((yield* Effect.flip(startSession(sessionId)))._tag).toBe("Rejected");
        expect((yield* Effect.flip(startSession(sessionId, "k2")))._tag).toBe("Rejected");
        expect((yield* readStream(`session/${sessionId}`)).length).toBe(1);
      }),
    ));

  it("answers a retried command as the first time, even if the state has moved on", () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        yield* startSession(sessionId);
        yield* sessions.end(sessionId, { endedAt: t0 }, { cause: user, idempotencyKey: "k-end" });
        yield* sessions.end(sessionId, { endedAt: t0 }, { cause: user, idempotencyKey: "k-end" });
        expect((yield* Effect.flip(sessions.end(sessionId, { endedAt: t0 }, { cause: user })))._tag).toBe("Rejected");
        yield* sessions.delete(sessionId, { cause: user, idempotencyKey: "k-del" });
        // The session is gone, yet the retried `end` still succeeds: it did happen.
        yield* sessions.end(sessionId, { endedAt: t0 }, { cause: user, idempotencyKey: "k-end" });
        yield* sessions.delete(sessionId, { cause: user, idempotencyKey: "k-del" });
        expect((yield* readStream(`session/${sessionId}`)).map((e) => e.type)).toEqual(["SessionStarted", "SessionEnded", "SessionDeleted"]);
      }),
    ));

  it("returns a new id for each marker, and the same id for a retry", () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        yield* startSession(sessionId);
        const input = { at: 5, label: "", source: "user" } as const;
        const first = yield* sessions.addMarker(sessionId, input, { cause: user, idempotencyKey: "m1" });
        const again = yield* sessions.addMarker(sessionId, input, { cause: user, idempotencyKey: "m1" });
        const second = yield* sessions.addMarker(sessionId, input, { cause: user, idempotencyKey: "m2" });
        const third = yield* sessions.addMarker(sessionId, input, { cause: user });
        expect(again).toBe(first);
        expect(new Set([first, second, third]).size).toBe(3);
        const markers = (yield* readStream(`session/${sessionId}`)).filter((e) => e.type === "MarkerAdded");
        expect(markers.map((e) => (e.payload as { markerId: string }).markerId)).toEqual([first, second, third]);
      }),
    ));

  it("rejects a marker whose key was used by a different command, as there is no id to return", () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        yield* startSession(sessionId, "shared");
        const error = yield* Effect.flip(sessions.addMarker(sessionId, { at: 1, label: "", source: "user" }, { cause: user, idempotencyKey: "shared" }));
        expect(error._tag).toBe("Rejected");
      }),
    ));

  it("fails with NotFound for a session that does not exist or was deleted, and deletes twice quietly", () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const missing = newId();
        const error = yield* Effect.flip(sessions.rename(missing, { title: "x" }, { cause: user }));
        expect(error).toMatchObject({ _tag: "NotFound", kind: "session", id: missing });
        expect((yield* Effect.flip(sessions.delete(missing, { cause: user })))._tag).toBe("NotFound");
        expect((yield* readStream(`session/${missing}`)).length).toBe(0);

        const sessionId = newId();
        yield* startSession(sessionId);
        yield* sessions.delete(sessionId, { cause: user });
        yield* sessions.delete(sessionId, { cause: user });
        expect((yield* Effect.flip(sessions.addMarker(sessionId, { at: 1, label: "", source: "user" }, { cause: user })))._tag).toBe("NotFound");
        expect((yield* Effect.flip(sessions.end(sessionId, { endedAt: t0 }, { cause: user })))._tag).toBe("NotFound");
        expect((yield* readStream(`session/${sessionId}`)).map((e) => e.type)).toEqual(["SessionStarted", "SessionDeleted"]);
      }),
    ));

  it("writes nothing when there is nothing to do", () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        yield* startSession(sessionId);
        yield* sessions.rename(sessionId, { title: "Game night" }, { cause: user, idempotencyKey: "r1" });
        expect((yield* readStream(`session/${sessionId}`)).length).toBe(1);
      }),
    ));

  it("turns schema violations into Rejected and writes nothing", () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        const tooLong = yield* Effect.flip(sessions.start({ sessionId, title: "x".repeat(101), startedAt: t0 }, { cause: user }));
        expect(tooLong._tag).toBe("Rejected");
        expect((yield* readStream(`session/${sessionId}`)).length).toBe(0);

        yield* startSession(sessionId);
        const negative = yield* Effect.flip(sessions.addMarker(sessionId, { at: -1, label: "", source: "user" }, { cause: user }));
        expect(negative).toMatchObject({ _tag: "Rejected", reason: expect.stringContaining("MarkerAdded") });
        const renamed = yield* Effect.flip(sessions.rename(sessionId, { title: "" }, { cause: user }));
        expect(renamed._tag).toBe("Rejected");
        const badDate = yield* Effect.flip(sessions.end(sessionId, { endedAt: new Date("nonsense") }, { cause: user }));
        expect(badDate._tag).toBe("Rejected");
        expect((yield* readStream(`session/${sessionId}`)).length).toBe(1);
      }),
    ));

  it("reports an event it cannot read as a store error, not as a rejection", () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const store = yield* EventStore;
        const sessionId = newId();
        yield* store.append(`session/${sessionId}`, 0, [{ type: "FromTheFuture", payload: {}, meta: { schemaVersion: 1, cause: system } }]);
        const error = yield* Effect.flip(sessions.rename(sessionId, { title: "x" }, { cause: user }));
        expect(error._tag).toBe("EventStoreError");
      }),
    ));
});

describe("clip commands on the event store", () => {
  const request = (clipId: Id, start = 10, end = 40) =>
    Effect.gen(function* () {
      const clips = yield* ClipCommands;
      yield* clips.request(
        { clipId, sessionId: newId(), title: "Triple KO", start, end, layout: { cams: [], audioTrackIds: [] }, requestedByUserId: "user-1" },
        { cause: user, idempotencyKey: `request-${clipId}` },
      );
    });

  it("records a clip's life in its own stream, stamping the request with the current time", () =>
    run(
      Effect.gen(function* () {
        const clips = yield* ClipCommands;
        const clipId = newId();
        const before = Date.now();
        yield* request(clipId);
        yield* request(clipId); // a retry: same key
        yield* clips.complete(clipId, { file: "clips/a.mp4", duration: 30, sizeBytes: 123, width: 1280, height: 720 }, { cause: { _tag: "Workflow", executionId: "render-1" } });
        yield* clips.setVisibility(clipId, { public: true }, { cause: user });
        yield* clips.setVisibility(clipId, { public: true }, { cause: user });
        yield* clips.rename(clipId, { title: "Better" }, { cause: user });
        yield* clips.delete(clipId, { cause: user });
        yield* clips.delete(clipId, { cause: user });

        const events = yield* readStream(`clip/${clipId}`);
        expect(events.map((e) => e.type)).toEqual(["ClipRequested", "ClipRendered", "ClipVisibilityChanged", "ClipRenamed", "ClipDeleted"]);
        expect(events.map((e) => e.version)).toEqual([1, 2, 3, 4, 5]);
        expect(events[0]!.meta).toEqual({ schemaVersion: 1, cause: user, idempotencyKey: `request-${clipId}` });
        expect(events[1]!.meta.cause).toEqual({ _tag: "Workflow", executionId: "render-1" });
        const requestedAt = Date.parse((events[0]!.payload as { requestedAt: string }).requestedAt);
        expect(requestedAt).toBeGreaterThanOrEqual(before);
        expect(requestedAt).toBeLessThanOrEqual(Date.now());
        expect((yield* Effect.flip(clips.rename(clipId, { title: "x" }, { cause: user })))).toMatchObject({ _tag: "NotFound", kind: "clip", id: clipId });
      }),
    ));

  it("rejects bad requests, and completing or failing a clip that is not rendering", () =>
    run(
      Effect.gen(function* () {
        const clips = yield* ClipCommands;
        expect((yield* Effect.flip(request(newId(), 40, 40)))._tag).toBe("Rejected");
        expect((yield* Effect.flip(request(newId(), 0, 601)))._tag).toBe("Rejected");
        expect((yield* Effect.flip(request(newId(), -1, 5)))._tag).toBe("Rejected");

        const clipId = newId();
        expect((yield* Effect.flip(clips.fail(clipId, { reason: "x" }, { cause: system })))._tag).toBe("NotFound");
        yield* request(clipId);
        yield* clips.fail(clipId, { reason: "ffmpeg exited with 1" }, { cause: system });
        expect((yield* Effect.flip(clips.fail(clipId, { reason: "again" }, { cause: system })))._tag).toBe("Rejected");
        expect((yield* Effect.flip(clips.complete(clipId, { file: "f", duration: 1, sizeBytes: 1, width: 1, height: 1 }, { cause: system })))._tag).toBe("Rejected");
        expect((yield* readStream(`clip/${clipId}`)).map((e) => e.type)).toEqual(["ClipRequested", "ClipFailed"]);
      }),
    ));
});

describe("player commands on the event store", () => {
  it("records a player's life in its own stream", () =>
    run(
      Effect.gen(function* () {
        const players = yield* PlayerCommands;
        const playerId = newId();
        const other = newId();
        expect((yield* Effect.flip(players.linkOnlineName(playerId, { name: "ADA", moduleId: "smash" }, { cause: user })))).toMatchObject({
          _tag: "NotFound",
          kind: "player",
          id: playerId,
        });
        yield* players.register({ playerId, displayName: "Ada", userId: "user-1" }, { cause: user, idempotencyKey: "reg" });
        yield* players.register({ playerId, displayName: "Ada", userId: "user-1" }, { cause: user, idempotencyKey: "reg" });
        expect((yield* Effect.flip(players.register({ playerId, displayName: "Ada" }, { cause: user })))._tag).toBe("Rejected");
        yield* players.linkOnlineName(playerId, { name: "ADA", moduleId: "smash" }, { cause: user });
        yield* players.linkOnlineName(playerId, { name: "ADA", moduleId: "smash" }, { cause: user });
        expect((yield* Effect.flip(players.merge(playerId, { intoPlayerId: playerId }, { cause: user })))._tag).toBe("Rejected");
        expect((yield* Effect.flip(players.register({ playerId: newId(), displayName: "" }, { cause: user })))._tag).toBe("Rejected");
        yield* players.merge(playerId, { intoPlayerId: other }, { cause: user, idempotencyKey: "merge" });
        yield* players.merge(playerId, { intoPlayerId: other }, { cause: user, idempotencyKey: "merge" });
        expect((yield* Effect.flip(players.linkOnlineName(playerId, { name: "NEW", moduleId: "smash" }, { cause: user })))._tag).toBe("Rejected");

        const events = yield* readStream(`player/${playerId}`);
        expect(events.map((e) => e.type)).toEqual(["PlayerRegistered", "OnlineNameLinked", "PlayerMerged"]);
        expect(events.map((e) => e.version)).toEqual([1, 2, 3]);
        expect(events[0]!.payload).toEqual({ playerId, displayName: "Ada", userId: "user-1" });
        expect(events[0]!.meta).toEqual({ schemaVersion: 1, cause: user, idempotencyKey: "reg" });
        expect(events[2]!.payload).toEqual({ intoPlayerId: other });
      }),
    ));
});

describe("two writers on one stream", () => {
  it("lets concurrent commands both take effect, with consecutive versions", async () => {
    let conflicts = 0;
    // Yielding after each read makes every command read before any appends,
    // so all but one append at a stale version and must decide again.
    const store = storeWith((inner) => ({
      readStream: (stream, options) => inner.readStream(stream, options).pipe(Effect.tap(() => Effect.yieldNow)),
      append: (stream, version, events) =>
        inner.append(stream, version, events).pipe(Effect.tapError((error) => Effect.sync(() => (error._tag === "VersionConflict" ? conflicts++ : 0)))),
    }));
    await run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        yield* startSession(sessionId);
        const [markerA, , markerB] = yield* Effect.all(
          [
            sessions.addMarker(sessionId, { at: 1, label: "a", source: "user" }, { cause: user, idempotencyKey: "a" }),
            sessions.rename(sessionId, { title: "Finals" }, { cause: user }),
            sessions.addMarker(sessionId, { at: 2, label: "b", source: "user" }, { cause: user, idempotencyKey: "b" }),
          ],
          { concurrency: "unbounded" },
        );
        const events = yield* readStream(`session/${sessionId}`);
        expect(events.map((e) => e.version)).toEqual([1, 2, 3, 4]);
        expect(events.map((e) => e.type).sort()).toEqual(["MarkerAdded", "MarkerAdded", "SessionRenamed", "SessionStarted"]);
        const markerIds = events.filter((e) => e.type === "MarkerAdded").map((e) => (e.payload as { markerId: string }).markerId);
        expect(markerIds.sort()).toEqual([markerA, markerB].sort());
      }),
      store,
    );
    // Without real conflicts this test would prove nothing.
    expect(conflicts).toBeGreaterThanOrEqual(2);
  });

  /**
   * A store where another writer gets in just before the second append.
   * (The first append is the `start` that sets each test up.)
   */
  const storeWithRival = (rival: Parameters<EventStoreShape["append"]>[2]) => {
    const seen = { appends: 0 };
    const store = storeWith((inner) => ({
      append: (stream, version, events) =>
        Effect.suspend(() => {
          seen.appends++;
          const first = seen.appends === 2 ? inner.append(stream, version, rival) : Effect.void;
          return first.pipe(Effect.andThen(inner.append(stream, version, events)));
        }),
    }));
    return { store, seen };
  };

  it("decides again on the new state after losing a race: here the session was ended meanwhile", async () => {
    const sessionId = newId();
    const { store, seen } = storeWithRival([coreEvents.make(SessionEnded, { endedAt: timestamp(t0) }, { cause: system })]);
    await run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        yield* startSession(sessionId);
        const error = yield* Effect.flip(sessions.end(sessionId, { endedAt: t0 }, { cause: user }));
        expect(error).toMatchObject({ _tag: "Rejected" });
        expect((yield* readStream(`session/${sessionId}`)).map((e) => e.type)).toEqual(["SessionStarted", "SessionEnded"]);
      }),
      store,
    );
    // start, then `end` once: the second look rejected without appending again.
    expect(seen.appends).toBe(2);
  });

  it("returns the stored marker when the same key was written between its read and its append", async () => {
    const winner = newId();
    const { store, seen } = storeWithRival([
      coreEvents.make(MarkerAdded, { markerId: winner, at: 3, label: "", source: "user" }, { cause: user, idempotencyKey: "m" }),
    ]);
    await run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        yield* startSession(sessionId);
        const id = yield* sessions.addMarker(sessionId, { at: 3, label: "", source: "user" }, { cause: user, idempotencyKey: "m" });
        expect(id).toBe(winner);
        expect((yield* readStream(`session/${sessionId}`)).map((e) => e.type)).toEqual(["SessionStarted", "MarkerAdded"]);
      }),
      store,
    );
    expect(seen.appends).toBe(2);
  });

  it("keeps a command that lost a race to an unrelated event", async () => {
    const { store } = storeWithRival([coreEvents.make(MarkerAdded, { markerId: newId(), at: 3, label: "", source: "seed" }, { cause: system })]);
    await run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        yield* startSession(sessionId);
        yield* sessions.rename(sessionId, { title: "Finals" }, { cause: user });
        const events = yield* readStream(`session/${sessionId}`);
        expect(events.map((e) => e.type)).toEqual(["SessionStarted", "MarkerAdded", "SessionRenamed"]);
        expect(events.map((e) => e.version)).toEqual([1, 2, 3]);
      }),
      store,
    );
  });

  it("gives up with a store error when the stream never stops moving", async () => {
    let appends = 0;
    const store = storeWith((inner) => ({
      append: (stream, version, events) =>
        Effect.suspend(() => {
          appends++;
          return appends === 1
            ? inner.append(stream, version, events)
            : Effect.fail(new VersionConflict({ streamId: stream, expectedVersion: version, actualVersion: version + 1 }));
        }),
    }));
    await run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        yield* startSession(sessionId);
        const error = yield* Effect.flip(sessions.rename(sessionId, { title: "Finals" }, { cause: user }));
        expect(error._tag).toBe("EventStoreError");
      }),
      store,
    );
    expect(appends).toBe(1 + MAX_ATTEMPTS);
  });
});
