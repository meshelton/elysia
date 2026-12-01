/**
 * The read models: what each event does to them, on real Postgres tables fed
 * from an in-memory log.
 */
import {
  ClipDeleted,
  ClipFailed,
  ClipRenamed,
  ClipRendered,
  ClipRequested,
  ClipVisibilityChanged,
  coreEvents,
  MarkerAdded,
  MatchEnded,
  MatchStarted,
  newId,
  OnlineNameLinked,
  PlayerMerged,
  PlayerRegistered,
  SessionAssembled,
  SessionDeleted,
  SessionEnded,
  SessionRenamed,
  SessionStarted,
  Timestamp,
  TrackRecorded,
  type AssembledTrack,
  type ClipLayout,
  type Id,
  type NewEvent,
} from "@smash-clips/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import type { SqlClient } from "effect/sql/SqlClient";
import { describe, expect, it } from "vitest";
import { readModelProjections, readModelsPostgres } from "../src/projections/ReadModelsPostgres.ts";
import { ProjectionRunner } from "../src/projections/runner.ts";
import { appendTo, freshSql, runWithLogAndDatabase } from "../src/projections/testSupport.ts";
import type { EventStore } from "../src/services/EventStore.ts";
import { ReadModels } from "../src/services/ReadModels.ts";

const cause = { _tag: "System" } as const;
const at = (time: string) => Timestamp.make(`2026-11-30T${time}Z`);

/** Run against empty tables with the runner going in the background. */
const run = <A, E>(effect: Effect.Effect<A, E, ReadModels | ProjectionRunner | SqlClient | EventStore>) =>
  runWithLogAndDatabase(effect.pipe(Effect.provide(readModelsPostgres({ pollInterval: "20 millis" }))));

/** Append, then wait for the read models, as an API handler would. */
const write = (streamId: string, ...events: ReadonlyArray<NewEvent>) =>
  Effect.gen(function* () {
    const read = yield* ReadModels;
    const seq = yield* appendTo(streamId, ...events);
    yield* read.caughtUpTo(seq);
    return seq;
  });

const sessionStream = (id: Id) => `session/${id}`;
const clipStream = (id: Id) => `clip/${id}`;
const playerStream = (id: Id) => `player/${id}`;
const matchStream = (id: Id) => `match/${id}`;

const started = (sessionId: Id, title: string, startedAt: string, moduleId?: string) =>
  coreEvents.make(
    SessionStarted,
    { sessionId, title, startedAt: at(startedAt), ...(moduleId ? { moduleId } : {}) },
    { cause },
  );
const markerAt = (seconds: number, label: string, markerId: Id = newId()) =>
  coreEvents.make(MarkerAdded, { markerId, at: seconds, label, source: "user" }, { cause });

const layout = (gameTrackId: Id, camTrackId: Id): ClipLayout => ({
  gameTrackId,
  cams: [{ trackId: camTrackId, x: -0.1, y: 0.5, w: 0.25 }],
  audioTrackIds: [gameTrackId],
});
const requested = (clipId: Id, sessionId: Id, title: string, requestedAt: string, clipLayout?: ClipLayout) =>
  coreEvents.make(
    ClipRequested,
    {
      clipId,
      sessionId,
      title,
      start: 10,
      end: 25.5,
      layout: clipLayout ?? { cams: [], audioTrackIds: [] },
      requestedByUserId: "user-1",
      requestedAt: at(requestedAt),
    },
    { cause },
  );
const rendered = (file: string, sizeBytes: number) =>
  coreEvents.make(ClipRendered, { file, duration: 15.5, sizeBytes, width: 1920, height: 1080 }, { cause });

describe("sessions", () => {
  it("a started session is listed as recording, with what SessionStarted said", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const id = newId();
        yield* write(sessionStream(id), started(id, "Friday", "20:00:00", "smash"));
        expect(yield* read.listSessions).toEqual([
          {
            id,
            title: "Friday",
            startedAt: "2026-11-30T20:00:00Z",
            status: "recording",
            moduleId: "smash",
            clipCount: 0,
          },
        ]);
        expect(yield* read.getSession(id)).toEqual({
          id,
          title: "Friday",
          startedAt: "2026-11-30T20:00:00Z",
          status: "recording",
          moduleId: "smash",
          clipCount: 0,
          tracks: [],
          markers: [],
          matches: [],
          recordedTracks: [],
        });
        expect(yield* read.getSession(newId())).toBeUndefined();
      }),
    ));

  it("moves through assembling to ready, and gets its tracks and duration when assembled", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const id = newId();
        const stream = sessionStream(id);
        const game: AssembledTrack = {
          trackId: newId(),
          kind: "game",
          label: "Switch",
          offset: 0,
          original: `sessions/${id}/original/game.mp4`,
          preview: `sessions/${id}/preview/game.mp4`,
          width: 1920,
          height: 1080,
          fps: 59.94,
          hasAudio: true,
        };
        // A mic has no preview and no picture: the optional fields must stay absent, not become null.
        const mic: AssembledTrack = {
          trackId: newId(),
          kind: "mic",
          label: "Sam",
          ownerUserId: "user-sam",
          offset: -0.25,
          original: `sessions/${id}/original/sam.m4a`,
          hasAudio: true,
        };
        yield* write(stream, started(id, "Friday", "20:00:00"));

        // A raw recording is not a track of the session yet.
        yield* write(
          stream,
          coreEvents.make(
            TrackRecorded,
            {
              trackId: newId(),
              kind: "game",
              label: "Switch",
              startedAt: at("20:00:01"),
              endedAt: at("21:00:00"),
              file: "raw/night/switch.mp4",
              mimeType: "video/mp4",
            },
            { cause },
          ),
        );
        expect((yield* read.getSession(id))?.tracks).toEqual([]);

        yield* write(stream, coreEvents.make(SessionEnded, { endedAt: at("21:00:00") }, { cause }));
        const assembling = yield* read.getSession(id);
        expect(assembling?.status).toBe("assembling");
        expect(assembling?.tracks).toEqual([]);
        expect(assembling).not.toHaveProperty("duration");

        yield* write(
          stream,
          coreEvents.make(
            SessionAssembled,
            { duration: 3599.5, referenceTrackId: game.trackId, tracks: [game, mic] },
            { cause },
          ),
        );
        const ready = yield* read.getSession(id);
        expect(ready?.status).toBe("ready");
        expect(ready?.duration).toBe(3599.5);
        // Same tracks, same order, same fields.
        expect(ready?.tracks).toEqual([game, mic]);
        expect((yield* read.listSessions)[0]).toMatchObject({ status: "ready", duration: 3599.5 });

        // Assembled again (say, after a fix): the new tracks replace the old ones.
        yield* write(
          stream,
          coreEvents.make(SessionAssembled, { duration: 3600, referenceTrackId: mic.trackId, tracks: [mic] }, { cause }),
        );
        expect((yield* read.getSession(id))?.tracks).toEqual([mic]);
      }),
    ));

  it("SessionRenamed changes the title of that session only", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const one = newId();
        const two = newId();
        yield* write(sessionStream(one), started(one, "One", "20:00:00"));
        yield* write(sessionStream(two), started(two, "Two", "21:00:00"));
        yield* write(sessionStream(one), coreEvents.make(SessionRenamed, { title: "Uno" }, { cause }));
        expect((yield* read.getSession(one))?.title).toBe("Uno");
        expect((yield* read.getSession(two))?.title).toBe("Two");
      }),
    ));

  it("lists sessions newest first by start time, not by the order they were written", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const titles = Effect.map(read.listSessions, (sessions) => sessions.map((session) => session.title));
        const add = (title: string, time: string) => {
          const id = newId();
          return write(sessionStream(id), started(id, title, time));
        };
        yield* add("middle", "20:00:00");
        yield* add("oldest", "19:00:00");
        yield* add("newest", "22:00:00");
        // Half a second later than "middle": as text, "20:00:00.5Z" sorts before "20:00:00Z".
        yield* add("middle and a half", "20:00:00.5");
        expect(yield* titles).toEqual(["newest", "middle and a half", "middle", "oldest"]);
      }),
    ));

  it("keeps markers per session, in timeline order", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const one = newId();
        const two = newId();
        const late = newId();
        const early = newId();
        yield* write(sessionStream(one), started(one, "One", "20:00:00"), markerAt(90, "late", late));
        yield* write(sessionStream(two), started(two, "Two", "21:00:00"), markerAt(5, "other session"));
        yield* write(sessionStream(one), markerAt(12.5, "early", early));
        expect((yield* read.getSession(one))?.markers).toEqual([
          { markerId: early, at: 12.5, label: "early", source: "user" },
          { markerId: late, at: 90, label: "late", source: "user" },
        ]);
        expect((yield* read.getSession(two))?.markers.map((marker) => marker.label)).toEqual(["other session"]);
      }),
    ));

  it("SessionDeleted removes the session, and its clips, from every read", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const gone = newId();
        const kept = newId();
        const clipOfGone = newId();
        const clipOfKept = newId();
        yield* write(sessionStream(gone), started(gone, "Gone", "20:00:00"), markerAt(1, "m"));
        yield* write(sessionStream(kept), started(kept, "Kept", "21:00:00"));
        yield* write(clipStream(clipOfGone), requested(clipOfGone, gone, "a", "20:10:00"));
        yield* write(clipStream(clipOfKept), requested(clipOfKept, kept, "b", "21:10:00"));
        expect((yield* read.listSessions).map((session) => session.id)).toEqual([kept, gone]);
        expect(yield* read.getClip(clipOfGone)).toBeDefined();

        yield* write(sessionStream(gone), coreEvents.make(SessionDeleted, {}, { cause }));
        expect((yield* read.listSessions).map((session) => session.id)).toEqual([kept]);
        expect(yield* read.getSession(gone)).toBeUndefined();
        expect(yield* read.listClips(gone)).toEqual([]);
        expect(yield* read.getClip(clipOfGone)).toBeUndefined();
        // The other session and its clip are untouched.
        expect((yield* read.getSession(kept))?.clipCount).toBe(1);
        expect((yield* read.getClip(clipOfKept))?.title).toBe("b");
      }),
    ));
});

describe("clips", () => {
  it("a requested clip is rendering, private, and carries its request", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const sessionId = newId();
        const clipId = newId();
        const clipLayout = layout(newId(), newId());
        yield* write(sessionStream(sessionId), started(sessionId, "Friday", "20:00:00"));
        yield* write(clipStream(clipId), requested(clipId, sessionId, "Nice combo", "20:30:00", clipLayout));
        const expected = {
          id: clipId,
          sessionId,
          title: "Nice combo",
          status: "rendering",
          start: 10,
          end: 25.5,
          layout: clipLayout,
          public: false,
          createdAt: "2026-11-30T20:30:00Z",
          createdByUserId: "user-1",
        };
        expect(yield* read.getClip(clipId)).toEqual(expected);
        expect(yield* read.listClips(sessionId)).toEqual([expected]);
        expect(yield* read.getClip(newId())).toBeUndefined();
      }),
    ));

  it("becomes ready with its file when rendered, or failed with the reason", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const sessionId = newId();
        const good = newId();
        const bad = newId();
        yield* write(clipStream(good), requested(good, sessionId, "good", "20:30:00"));
        yield* write(clipStream(bad), requested(bad, sessionId, "bad", "20:31:00"));

        // Larger than a 32-bit integer, as a long clip can be.
        yield* write(clipStream(good), rendered(`clips/${good}.mp4`, 5_000_000_000));
        yield* write(clipStream(bad), coreEvents.make(ClipFailed, { reason: "ffmpeg exited with 1" }, { cause }));

        expect(yield* read.getClip(good)).toMatchObject({
          status: "ready",
          file: `clips/${good}.mp4`,
          sizeBytes: 5_000_000_000,
        });
        expect(yield* read.getClip(good)).not.toHaveProperty("failure");
        const failed = yield* read.getClip(bad);
        expect(failed).toMatchObject({ status: "failed", failure: "ffmpeg exited with 1" });
        expect(failed).not.toHaveProperty("file");

        // A retry that works clears the failure.
        yield* write(clipStream(bad), rendered(`clips/${bad}.mp4`, 1000));
        const retried = yield* read.getClip(bad);
        expect(retried).toMatchObject({ status: "ready", file: `clips/${bad}.mp4` });
        expect(retried).not.toHaveProperty("failure");
      }),
    ));

  it("ClipRenamed and ClipVisibilityChanged change only their clip", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const sessionId = newId();
        const one = newId();
        const two = newId();
        yield* write(clipStream(one), requested(one, sessionId, "one", "20:30:00"));
        yield* write(clipStream(two), requested(two, sessionId, "two", "20:31:00"));
        yield* write(
          clipStream(one),
          coreEvents.make(ClipRenamed, { title: "uno" }, { cause }),
          coreEvents.make(ClipVisibilityChanged, { public: true }, { cause }),
        );
        expect(yield* read.getClip(one)).toMatchObject({ title: "uno", public: true });
        expect(yield* read.getClip(two)).toMatchObject({ title: "two", public: false });

        yield* write(clipStream(one), coreEvents.make(ClipVisibilityChanged, { public: false }, { cause }));
        expect((yield* read.getClip(one))?.public).toBe(false);
      }),
    ));

  it("lists a session's clips newest first, and only that session's", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const sessionId = newId();
        const other = newId();
        const add = (session: Id, title: string, time: string) => {
          const id = newId();
          return write(clipStream(id), requested(id, session, title, time));
        };
        yield* add(sessionId, "second", "20:31:00");
        yield* add(sessionId, "first", "20:30:00");
        yield* add(other, "elsewhere", "20:35:00");
        yield* add(sessionId, "third", "20:32:00");
        expect((yield* read.listClips(sessionId)).map((clip) => clip.title)).toEqual(["third", "second", "first"]);
      }),
    ));

  it("ClipDeleted removes the clip, and clipCount counts only clips that still exist", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const sessionId = newId();
        const other = newId();
        const one = newId();
        const two = newId();
        const elsewhere = newId();
        const count = (id: Id) => Effect.map(read.getSession(id), (session) => session?.clipCount);
        yield* write(sessionStream(sessionId), started(sessionId, "Friday", "20:00:00"));
        yield* write(sessionStream(other), started(other, "Saturday", "21:00:00"));
        yield* write(clipStream(one), requested(one, sessionId, "one", "20:30:00"));
        yield* write(clipStream(two), requested(two, sessionId, "two", "20:31:00"));
        yield* write(clipStream(elsewhere), requested(elsewhere, other, "elsewhere", "21:30:00"));
        expect(yield* count(sessionId)).toBe(2);
        expect(yield* count(other)).toBe(1);

        yield* write(clipStream(one), coreEvents.make(ClipDeleted, {}, { cause }));
        expect(yield* read.getClip(one)).toBeUndefined();
        expect((yield* read.listClips(sessionId)).map((clip) => clip.id)).toEqual([two]);
        expect(yield* count(sessionId)).toBe(1);
        expect(yield* count(other)).toBe(1);
        // The list reports the same count as the detail.
        expect((yield* read.listSessions).map((session) => [session.title, session.clipCount])).toEqual([
          ["Saturday", 1],
          ["Friday", 1],
        ]);
      }),
    ));
});

describe("players", () => {
  const registered = (playerId: Id, displayName: string, userId?: string) =>
    coreEvents.make(PlayerRegistered, { playerId, displayName, ...(userId ? { userId } : {}) }, { cause });
  const linked = (name: string, moduleId: string) => coreEvents.make(OnlineNameLinked, { name, moduleId }, { cause });

  it("finds a user's player with its online names, in the order they were linked", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const sam = newId();
        const guest = newId();
        yield* write(playerStream(sam), registered(sam, "Sam", "user-sam"));
        // A guest has a player but no user, so no user finds it.
        yield* write(playerStream(guest), registered(guest, "Guest"), linked("gst", "smash"));
        expect(yield* read.getPlayerByUser("user-sam")).toEqual({
          id: sam,
          displayName: "Sam",
          userId: "user-sam",
          onlineNames: [],
        });

        yield* write(playerStream(sam), linked("SAMMY", "smash"), linked("sam_the_engineer", "factorio"));
        expect((yield* read.getPlayerByUser("user-sam"))?.onlineNames).toEqual([
          { name: "SAMMY", moduleId: "smash" },
          { name: "sam_the_engineer", moduleId: "factorio" },
        ]);
        expect(yield* read.getPlayerByUser("user-nobody")).toBeUndefined();
      }),
    ));

  it("PlayerMerged hides the merged player and moves its online names to the target", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const sam = newId();
        const duplicate = newId();
        yield* write(playerStream(sam), registered(sam, "Sam", "user-sam"), linked("SAMMY", "smash"));
        yield* write(
          playerStream(duplicate),
          registered(duplicate, "Sam (old account)", "user-old"),
          linked("S4M", "smash"),
          linked("sam_f", "factorio"),
        );
        expect((yield* read.getPlayerByUser("user-old"))?.id).toBe(duplicate);

        yield* write(playerStream(duplicate), coreEvents.make(PlayerMerged, { intoPlayerId: sam }, { cause }));
        expect(yield* read.getPlayerByUser("user-old")).toBeUndefined();
        const merged = yield* read.getPlayerByUser("user-sam");
        expect(merged?.id).toBe(sam);
        expect(merged?.onlineNames).toEqual([
          { name: "SAMMY", moduleId: "smash" },
          { name: "S4M", moduleId: "smash" },
          { name: "sam_f", moduleId: "factorio" },
        ]);

        // A name linked to the merged player afterwards still lands on the target.
        yield* write(playerStream(duplicate), linked("late", "smash"));
        expect((yield* read.getPlayerByUser("user-sam"))?.onlineNames.map((n) => n.name)).toContain("late");
      }),
    ));

  it("a chain of merges ends at the last target", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const [a, b, c] = [newId(), newId(), newId()];
        yield* write(playerStream(a), registered(a, "A", "user-a"), linked("a", "smash"));
        yield* write(playerStream(b), registered(b, "B", "user-b"), linked("b", "smash"));
        yield* write(playerStream(c), registered(c, "C", "user-c"));
        yield* write(playerStream(a), coreEvents.make(PlayerMerged, { intoPlayerId: b }, { cause }));
        yield* write(playerStream(b), coreEvents.make(PlayerMerged, { intoPlayerId: c }, { cause }));
        // Linked to the first player after both merges.
        yield* write(playerStream(a), linked("a2", "smash"));
        expect(yield* read.getPlayerByUser("user-a")).toBeUndefined();
        expect(yield* read.getPlayerByUser("user-b")).toBeUndefined();
        expect((yield* read.getPlayerByUser("user-c"))?.onlineNames.map((n) => n.name)).toEqual(["a", "b", "a2"]);
      }),
    ));
});

describe("replay and catching up", () => {
  /** Everything the read models can be asked, for comparing two builds of them. */
  const snapshot = (ids: {
    sessions: ReadonlyArray<Id>;
    clips: ReadonlyArray<Id>;
    matches: ReadonlyArray<Id>;
    users: ReadonlyArray<string>;
  }) =>
    Effect.gen(function* () {
      const read = yield* ReadModels;
      return {
        list: yield* read.listSessions,
        byStatus: yield* Effect.forEach(["recording", "assembling", "ready"] as const, read.listSessionsWithStatus),
        sessions: yield* Effect.forEach(ids.sessions, read.getSession),
        matches: yield* Effect.forEach(ids.matches, read.getMatch),
        clipLists: yield* Effect.forEach(ids.sessions, read.listClips),
        clips: yield* Effect.forEach(ids.clips, read.getClip),
        players: yield* Effect.forEach(ids.users, read.getPlayerByUser),
      };
    });

  it("replaying from zero gives the same read models as applying event by event", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const runner = yield* ProjectionRunner;
        const [s1, s2, s3] = [newId(), newId(), newId()];
        const [c1, c2, c3, c4] = [newId(), newId(), newId(), newId()];
        const [p1, p2] = [newId(), newId()];
        const [m1, m2, m3] = [newId(), newId(), newId()];
        const game = newId();
        const raw = (trackId: Id, label: string, startedAt: string) =>
          coreEvents.make(
            TrackRecorded,
            {
              trackId,
              kind: "game",
              label,
              startedAt: at(startedAt),
              endedAt: at("19:30:00"),
              file: `raw/${label}.mp4`,
              mimeType: "video/mp4",
            },
            { cause },
          );
        const track: AssembledTrack = {
          trackId: game,
          kind: "game",
          label: "Switch",
          offset: 0,
          original: "o.mp4",
          preview: "p.mp4",
          width: 1280,
          height: 720,
          fps: 60,
          hasAudio: true,
        };
        // A log that uses every handled event type, the deletes and a merge, written one event at a time.
        const log: ReadonlyArray<readonly [string, NewEvent]> = [
          [sessionStream(s1), started(s1, "One", "19:00:00", "smash")],
          [playerStream(p1), coreEvents.make(PlayerRegistered, { playerId: p1, displayName: "Sam", userId: "u1" }, { cause })],
          [sessionStream(s1), markerAt(30, "wow")],
          [sessionStream(s2), started(s2, "Two", "20:00:00")],
          [clipStream(c1), requested(c1, s1, "c1", "19:10:00", layout(game, newId()))],
          // Recordings and matches, written out of start order, with one match left open.
          [sessionStream(s1), raw(newId(), "late", "19:05:00")],
          [sessionStream(s1), raw(game, "Switch", "19:00:01")],
          [matchStream(m2), coreEvents.make(MatchStarted, { matchId: m2, sessionId: s1, startedAt: 600 }, { cause })],
          [matchStream(m1), coreEvents.make(MatchStarted, { matchId: m1, sessionId: s1, startedAt: 30, mode: "1v1" }, { cause })],
          [matchStream(m1), coreEvents.make(MatchEnded, { endedAt: 200 }, { cause })],
          [sessionStream(s1), coreEvents.make(SessionEnded, { endedAt: at("19:30:00") }, { cause })],
          [playerStream(p2), coreEvents.make(PlayerRegistered, { playerId: p2, displayName: "Old", userId: "u2" }, { cause })],
          [playerStream(p2), coreEvents.make(OnlineNameLinked, { name: "old", moduleId: "smash" }, { cause })],
          [sessionStream(s1), coreEvents.make(SessionAssembled, { duration: 1800, referenceTrackId: game, tracks: [track] }, { cause })],
          [clipStream(c1), rendered("clips/c1.mp4", 123456)],
          [clipStream(c2), requested(c2, s1, "c2", "19:20:00")],
          [clipStream(c2), coreEvents.make(ClipFailed, { reason: "no" }, { cause })],
          [sessionStream(s1), markerAt(5, "early")],
          [clipStream(c3), requested(c3, s1, "c3", "19:25:00")],
          [clipStream(c3), coreEvents.make(ClipDeleted, {}, { cause })],
          [sessionStream(s1), coreEvents.make(SessionRenamed, { title: "One!" }, { cause })],
          [clipStream(c1), coreEvents.make(ClipRenamed, { title: "c1!" }, { cause })],
          [clipStream(c1), coreEvents.make(ClipVisibilityChanged, { public: true }, { cause })],
          [playerStream(p1), coreEvents.make(OnlineNameLinked, { name: "sam", moduleId: "smash" }, { cause })],
          [playerStream(p2), coreEvents.make(PlayerMerged, { intoPlayerId: p1 }, { cause })],
          [sessionStream(s3), started(s3, "Three", "21:00:00")],
          [clipStream(c4), requested(c4, s3, "c4", "21:10:00")],
          [sessionStream(s3), raw(newId(), "gone", "21:00:01")],
          [matchStream(m3), coreEvents.make(MatchStarted, { matchId: m3, sessionId: s3, startedAt: 1 }, { cause })],
          [sessionStream(s3), coreEvents.make(SessionDeleted, {}, { cause })],
        ];
        let last = 0;
        for (const [stream, event] of log) last = yield* write(stream, event);

        const ids = { sessions: [s1, s2, s3], clips: [c1, c2, c3, c4], matches: [m1, m2, m3], users: ["u1", "u2"] };
        const incremental = yield* snapshot(ids);
        // Guard against comparing two empty results.
        expect(incremental.list.map((session) => [session.title, session.clipCount])).toEqual([
          ["Two", 0],
          ["One!", 2],
        ]);
        expect(incremental.players[0]?.onlineNames).toHaveLength(2);
        expect(incremental.sessions[0]?.recordedTracks.map((recording) => recording.label)).toEqual(["Switch", "late"]);
        expect(incremental.sessions[0]?.matches.map((match) => [match.id, match.endedAt])).toEqual([
          [m1, 200],
          [m2, undefined],
        ]);
        expect(incremental.matches.map((match) => match?.id)).toEqual([m1, m2, undefined]);
        expect(incremental.byStatus.map((sessions) => sessions.map((session) => session.title))).toEqual([
          ["Two"],
          [],
          ["One!"],
        ]);

        // The same log into a brand-new database, in a few large batches.
        const fromZero = yield* Effect.gen(function* () {
          yield* (yield* ReadModels).caughtUpTo(last);
          return yield* snapshot(ids);
        }).pipe(Effect.provide(Layer.provideMerge(readModelsPostgres({ batchSize: 10 }), freshSql())));
        expect(fromZero).toEqual(incremental);

        // And rebuilding in place.
        for (const projection of readModelProjections) yield* runner.rebuild(projection.name);
        yield* read.caughtUpTo(last);
        expect(yield* snapshot(ids)).toEqual(incremental);
      }),
    ));

  it("caughtUpTo lets a reader see its own write", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        // Many times, so a read that only sometimes wins the race would show.
        for (let i = 0; i < 25; i++) {
          const id = newId();
          const seq = yield* appendTo(sessionStream(id), started(id, `night ${i}`, "20:00:00"));
          yield* read.caughtUpTo(seq);
          expect((yield* read.getSession(id))?.title).toBe(`night ${i}`);
        }
      }),
    ));

  it("caughtUpTo gives up after about two seconds, without failing, when the runner is stopped", () =>
    runWithLogAndDatabase(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const context = yield* Layer.buildWithScope(readModelsPostgres({ pollInterval: "20 millis" }), scope);
        const read = Context.get(context, ReadModels);
        const before = newId();
        yield* read.caughtUpTo(yield* appendTo(sessionStream(before), started(before, "before", "20:00:00")));

        // Stop the runner; the reads still work.
        yield* Scope.close(scope, Exit.void);
        const after = newId();
        const seq = yield* appendTo(sessionStream(after), started(after, "after", "21:00:00"));
        const startedWaiting = Date.now();
        yield* read.caughtUpTo(seq);
        const waited = Date.now() - startedWaiting;
        expect(waited).toBeGreaterThanOrEqual(1900);
        expect(waited).toBeLessThan(4000);
        // Still the old state: the wait ended because of the timeout, not because the event arrived.
        expect((yield* read.listSessions).map((session) => session.title)).toEqual(["before"]);
      }),
    ));
});
