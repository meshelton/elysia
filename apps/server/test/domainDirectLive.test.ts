/**
 * The live room's commands (feeds, their recordings, matches) run directly on
 * the in-memory event store: which stream the events land in, what they carry,
 * and that retries write nothing. The older commands are in
 * `domainDirect.test.ts`.
 */
import { newId, type Id } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vitest";
import { MatchCommandsDirect, SessionCommandsDirect } from "../src/domain/Direct.ts";
import { MatchCommands, SessionCommands } from "../src/services/Commands.ts";
import { EventStore } from "../src/services/EventStore.ts";
import { EventStoreMemory } from "../src/testing/EventStoreMemory.ts";

type Services = SessionCommands | MatchCommands | EventStore;

/** Each call gets a fresh, empty store, and a clock that only moves when told to. */
const run = <A, E>(effect: Effect.Effect<A, E, Services>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Layer.mergeAll(SessionCommandsDirect, MatchCommandsDirect).pipe(Layer.provideMerge(EventStoreMemory))),
      Effect.provide(TestClock.layer()),
    ),
  );

const user = { _tag: "User", userId: "user-ada" } as const;
/** How the room's reports arrive: from the workflow that handles its webhooks. */
const webhook = { _tag: "Workflow", executionId: "livekit-webhook-1" } as const;
const t0 = new Date("2026-11-30T20:00:00.000Z");
const later = (seconds: number) => new Date(t0.getTime() + seconds * 1000);

const startSession = (sessionId: Id) =>
  Effect.gen(function* () {
    const sessions = yield* SessionCommands;
    yield* sessions.start({ sessionId, title: "Game night", startedAt: t0 }, { cause: user });
  });

const readStream = (stream: string) =>
  Effect.gen(function* () {
    const store = yield* EventStore;
    return yield* store.readStream(stream);
  });

const countAll = Effect.gen(function* () {
  const store = yield* EventStore;
  return (yield* store.readAll({ after: 0, limit: 1000 })).length;
});

const gameFeed = (feedId: Id) => ({ feedId, kind: "game", ownerUserId: "user-ada", ownerName: "Ada", label: "Switch" }) as const;

describe("feeds and their recordings on the event store", () => {
  it("records a published feed in the session's stream, stamped with the clock's time", () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        const feedId = newId();
        yield* startSession(sessionId);
        yield* TestClock.setTime(later(7).getTime());
        yield* sessions.publishFeed(sessionId, gameFeed(feedId), { cause: webhook, idempotencyKey: "feed-1" });

        const events = yield* readStream(`session/${sessionId}`);
        expect(events.map((e) => e.type)).toEqual(["SessionStarted", "FeedPublished"]);
        expect(events[1]!.version).toBe(2);
        expect(events[1]!.payload).toEqual({ ...gameFeed(feedId), publishedAt: "2026-11-30T20:00:07.000Z" });
        expect(events[1]!.meta).toEqual({ schemaVersion: 1, cause: webhook, idempotencyKey: "feed-1" });
        expect(yield* countAll).toBe(2);
      }),
    ));

  it("writes nothing for a retry, nor for the same feed id under another key or none", () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        const feedId = newId();
        yield* startSession(sessionId);
        yield* sessions.publishFeed(sessionId, gameFeed(feedId), { cause: webhook, idempotencyKey: "feed-1" });
        yield* TestClock.setTime(later(30).getTime());
        yield* sessions.publishFeed(sessionId, gameFeed(feedId), { cause: webhook, idempotencyKey: "feed-1" });
        yield* sessions.publishFeed(sessionId, gameFeed(feedId), { cause: webhook, idempotencyKey: "feed-2" });
        yield* sessions.publishFeed(sessionId, { ...gameFeed(feedId), label: "Other" }, { cause: webhook });
        expect((yield* readStream(`session/${sessionId}`)).map((e) => e.type)).toEqual(["SessionStarted", "FeedPublished"]);
      }),
    ));

  it("fails with NotFound for a session that does not exist, and Rejected once it has ended", () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const missing = newId();
        expect(yield* Effect.flip(sessions.publishFeed(missing, gameFeed(newId()), { cause: webhook }))).toMatchObject({
          _tag: "NotFound",
          kind: "session",
          id: missing,
        });
        expect((yield* readStream(`session/${missing}`)).length).toBe(0);

        const sessionId = newId();
        yield* startSession(sessionId);
        yield* sessions.end(sessionId, { endedAt: later(60) }, { cause: user });
        expect((yield* Effect.flip(sessions.publishFeed(sessionId, gameFeed(newId()), { cause: webhook })))._tag).toBe("Rejected");
        expect((yield* readStream(`session/${sessionId}`)).map((e) => e.type)).toEqual(["SessionStarted", "SessionEnded"]);
      }),
    ));

  it("gives a track recorded with only its id, times and file the feed's kind, label and owner", () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        const feedId = newId();
        yield* startSession(sessionId);
        yield* sessions.publishFeed(sessionId, gameFeed(feedId), { cause: webhook });
        const recording = { trackId: feedId, startedAt: later(5), endedAt: later(65), file: `sessions/${sessionId}/original/${feedId}.mp4`, mimeType: "video/mp4" };
        yield* sessions.recordTrack(sessionId, recording, { cause: webhook, idempotencyKey: "egress-1" });
        // The recorder reports again: once as a retry, once without a key.
        yield* sessions.recordTrack(sessionId, recording, { cause: webhook, idempotencyKey: "egress-1" });
        yield* sessions.recordTrack(sessionId, recording, { cause: webhook });

        const events = yield* readStream(`session/${sessionId}`);
        expect(events.map((e) => e.type)).toEqual(["SessionStarted", "FeedPublished", "TrackRecorded"]);
        expect(events[2]!.payload).toEqual({
          trackId: feedId,
          kind: "game",
          ownerUserId: "user-ada",
          label: "Switch",
          startedAt: "2026-11-30T20:00:05.000Z",
          endedAt: "2026-11-30T20:01:05.000Z",
          file: `sessions/${sessionId}/original/${feedId}.mp4`,
          mimeType: "video/mp4",
        });
        expect(events[2]!.meta).toEqual({ schemaVersion: 1, cause: webhook, idempotencyKey: "egress-1" });
      }),
    ));

  it("lets explicit values win over the feed's, and rejects a bare track that has no feed", () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        const feedId = newId();
        const times = { startedAt: later(5), endedAt: later(65), mimeType: "video/mp4" };
        yield* startSession(sessionId);
        yield* sessions.publishFeed(sessionId, gameFeed(feedId), { cause: webhook });
        yield* sessions.recordTrack(sessionId, { trackId: feedId, kind: "camera", label: "Sam", ownerUserId: "user-sam", file: "a.mp4", ...times }, { cause: webhook });

        const stranger = newId();
        const bare = yield* Effect.flip(sessions.recordTrack(sessionId, { trackId: stranger, file: "b.mp4", ...times }, { cause: webhook }));
        expect(bare._tag).toBe("Rejected");
        const noLabel = yield* Effect.flip(sessions.recordTrack(sessionId, { trackId: stranger, kind: "mic", file: "b.mp4", ...times }, { cause: webhook }));
        expect(noLabel._tag).toBe("Rejected");
        // With both given, a track needs no feed.
        yield* sessions.recordTrack(sessionId, { trackId: stranger, kind: "mic", label: "Ada", file: "b.mp4", ...times }, { cause: webhook });

        const tracks = (yield* readStream(`session/${sessionId}`)).filter((e) => e.type === "TrackRecorded");
        expect(tracks.map((e) => e.payload)).toMatchObject([
          { trackId: feedId, kind: "camera", label: "Sam", ownerUserId: "user-sam" },
          { trackId: stranger, kind: "mic", label: "Ada" },
        ]);
        expect("ownerUserId" in (tracks[1]!.payload as object)).toBe(false);
      }),
    ));

  it("accepts a feed's recording after the session ended, and rejects it once assembled", () =>
    run(
      Effect.gen(function* () {
        const sessions = yield* SessionCommands;
        const sessionId = newId();
        const [first, second] = [newId(), newId()];
        const times = { startedAt: later(5), endedAt: later(65), mimeType: "video/mp4" };
        yield* startSession(sessionId);
        yield* sessions.publishFeed(sessionId, gameFeed(first), { cause: webhook });
        yield* sessions.publishFeed(sessionId, { ...gameFeed(second), kind: "camera", label: "Ada" }, { cause: webhook });
        yield* sessions.end(sessionId, { endedAt: later(60) }, { cause: user });
        yield* sessions.recordTrack(sessionId, { trackId: first, file: "a.mp4", ...times }, { cause: webhook });
        yield* sessions.assemble(
          sessionId,
          { duration: 60, referenceTrackId: first, tracks: [{ trackId: first, kind: "game", label: "Switch", offset: 5, original: "a.mp4", hasAudio: true }] },
          { cause: { _tag: "System" } },
        );
        const late = yield* Effect.flip(sessions.recordTrack(sessionId, { trackId: second, file: "b.mp4", ...times }, { cause: webhook }));
        expect(late._tag).toBe("Rejected");
        expect((yield* readStream(`session/${sessionId}`)).map((e) => e.type)).toEqual([
          "SessionStarted",
          "FeedPublished",
          "FeedPublished",
          "SessionEnded",
          "TrackRecorded",
          "SessionAssembled",
        ]);
      }),
    ));
});

describe("match commands on the event store", () => {
  it("records a match's life in its own stream, with the caller's cause and key", () =>
    run(
      Effect.gen(function* () {
        const matches = yield* MatchCommands;
        const matchId = newId();
        const sessionId = newId();
        yield* matches.start({ matchId, sessionId, startedAt: 120, mode: "doubles" }, { cause: user, idempotencyKey: "m-start" });
        yield* matches.end(matchId, { endedAt: 300.5 }, { cause: user, idempotencyKey: "m-end" });

        const events = yield* readStream(`match/${matchId}`);
        expect(events.map((e) => e.type)).toEqual(["MatchStarted", "MatchEnded"]);
        expect(events.map((e) => e.version)).toEqual([1, 2]);
        expect(events[0]!.payload).toEqual({ matchId, sessionId, startedAt: 120, mode: "doubles" });
        expect(events[0]!.meta).toEqual({ schemaVersion: 1, cause: user, idempotencyKey: "m-start" });
        // No outcome: nobody said who won.
        expect(events[1]!.payload).toEqual({ endedAt: 300.5 });
        expect(events[1]!.meta).toEqual({ schemaVersion: 1, cause: user, idempotencyKey: "m-end" });
        // Nothing went to the session's stream or anywhere else.
        expect((yield* readStream(`session/${sessionId}`)).length).toBe(0);
        expect(yield* countAll).toBe(2);
      }),
    ));

  it("rejects starting an existing match, but lets a retry with the same key through without writing", () =>
    run(
      Effect.gen(function* () {
        const matches = yield* MatchCommands;
        const input = { matchId: newId(), sessionId: newId(), startedAt: 0 };
        yield* matches.start(input, { cause: user, idempotencyKey: "k1" });
        yield* matches.start(input, { cause: user, idempotencyKey: "k1" });
        expect((yield* Effect.flip(matches.start(input, { cause: user })))._tag).toBe("Rejected");
        expect((yield* Effect.flip(matches.start(input, { cause: user, idempotencyKey: "k2" })))._tag).toBe("Rejected");
        const events = yield* readStream(`match/${input.matchId}`);
        expect(events.length).toBe(1);
        // No mode given: none stored.
        expect(events[0]!.payload).toEqual(input);
      }),
    ));

  it("rejects a start before the session's time zero and writes nothing", () =>
    run(
      Effect.gen(function* () {
        const matches = yield* MatchCommands;
        const matchId = newId();
        expect((yield* Effect.flip(matches.start({ matchId, sessionId: newId(), startedAt: -1 }, { cause: user })))._tag).toBe("Rejected");
        expect((yield* Effect.flip(matches.start({ matchId, sessionId: newId(), startedAt: Number.POSITIVE_INFINITY }, { cause: user })))._tag).toBe("Rejected");
        expect((yield* readStream(`match/${matchId}`)).length).toBe(0);
      }),
    ));

  it("fails with NotFound of kind match when ending a match that does not exist", () =>
    run(
      Effect.gen(function* () {
        const matches = yield* MatchCommands;
        const missing = newId();
        expect(yield* Effect.flip(matches.end(missing, { endedAt: 10 }, { cause: user }))).toMatchObject({ _tag: "NotFound", kind: "match", id: missing });
        expect((yield* readStream(`match/${missing}`)).length).toBe(0);
      }),
    ));

  it("rejects an end that is not after the start, and ending twice except as a retry", () =>
    run(
      Effect.gen(function* () {
        const matches = yield* MatchCommands;
        const matchId = newId();
        yield* matches.start({ matchId, sessionId: newId(), startedAt: 120 }, { cause: user });
        expect((yield* Effect.flip(matches.end(matchId, { endedAt: 120 }, { cause: user })))._tag).toBe("Rejected");
        expect((yield* Effect.flip(matches.end(matchId, { endedAt: 60 }, { cause: user })))._tag).toBe("Rejected");
        yield* matches.end(matchId, { endedAt: 121 }, { cause: user, idempotencyKey: "end" });
        yield* matches.end(matchId, { endedAt: 121 }, { cause: user, idempotencyKey: "end" });
        expect((yield* Effect.flip(matches.end(matchId, { endedAt: 500 }, { cause: user })))._tag).toBe("Rejected");
        expect((yield* readStream(`match/${matchId}`)).map((e) => e.type)).toEqual(["MatchStarted", "MatchEnded"]);
      }),
    ));
});
