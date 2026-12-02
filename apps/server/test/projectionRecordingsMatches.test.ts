/**
 * The phase 3 read models: a session's raw recordings, matches, and sessions
 * by status. Real Postgres tables fed from an in-memory log, as in
 * `projectionReadModels.test.ts` (which also holds the replay comparison).
 */
import {
  coreEvents,
  MatchEnded,
  MatchStarted,
  newId,
  SessionAssembled,
  SessionDeleted,
  SessionEnded,
  SessionStarted,
  Timestamp,
  TrackRecorded,
  type AssembledTrack,
  type Id,
  type NewEvent,
  type TrackKind,
} from "@smash-clips/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { SqlClient } from "effect/sql/SqlClient";
import { describe, expect, it } from "vitest";
import { readModelsPostgres } from "../src/projections/ReadModelsPostgres.ts";
import { appendTo, runWithLogAndDatabase } from "../src/projections/testSupport.ts";
import type { EventStore } from "../src/services/EventStore.ts";
import { ReadModels, type RecordedTrack } from "../src/services/ReadModels.ts";

const cause = { _tag: "System" } as const;
const at = (time: string) => Timestamp.make(`2026-11-30T${time}Z`);

/** Run against empty tables with the runner going in the background. */
const run = <A, E>(effect: Effect.Effect<A, E, ReadModels | SqlClient | EventStore>) =>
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
const matchStream = (id: Id) => `match/${id}`;

const started = (sessionId: Id, title: string, startedAt: string) =>
  coreEvents.make(SessionStarted, { sessionId, title, startedAt: at(startedAt) }, { cause });
const ended = (endedAt: string) => coreEvents.make(SessionEnded, { endedAt: at(endedAt) }, { cause });
const deleted = () => coreEvents.make(SessionDeleted, {}, { cause });

/** A recording as the read model should return it, and the event that reports it. */
const recording = (
  label: string,
  kind: TrackKind,
  startedAt: string,
  endedAt: string,
  ownerUserId?: string,
): RecordedTrack => ({
  trackId: newId(),
  kind,
  label,
  ...(ownerUserId ? { ownerUserId } : {}),
  startedAt: at(startedAt),
  endedAt: at(endedAt),
  file: `raw/${label}.mp4`,
  mimeType: kind === "mic" ? "audio/ogg" : "video/mp4",
});
const recorded = (track: RecordedTrack) =>
  coreEvents.make(
    TrackRecorded,
    { ...track, startedAt: Timestamp.make(track.startedAt), endedAt: Timestamp.make(track.endedAt) },
    { cause },
  );

const matchStarted = (matchId: Id, sessionId: Id, startedAt: number, mode?: string) =>
  coreEvents.make(MatchStarted, { matchId, sessionId, startedAt, ...(mode ? { mode } : {}) }, { cause });
const matchEnded = (endedAt: number) => coreEvents.make(MatchEnded, { endedAt }, { cause });

describe("recorded tracks", () => {
  it("lists a session's recordings in order of start, whatever order they were reported in", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const id = newId();
        const other = newId();
        // A feed's recording is reported when the feed stops, so the first to start is often the last to arrive.
        const game = recording("Switch", "game", "20:00:01", "21:00:00");
        const cam = recording("Sam cam", "camera", "20:05:00", "20:30:00", "user-sam");
        // Two that start at the same instant keep the order they were written in.
        const micA = recording("Sam", "mic", "20:05:00", "20:31:00", "user-sam");
        // Half a second later. Compared as text, "20:05:00.5Z" would sort before "20:05:00Z".
        const half = recording("Alex", "mic", "20:05:00.5", "20:40:00", "user-alex");
        const elsewhere = recording("Other", "game", "19:00:00", "19:30:00");

        yield* write(sessionStream(id), started(id, "Friday", "20:00:00"));
        yield* write(sessionStream(other), started(other, "Other", "19:00:00"), recorded(elsewhere));
        expect((yield* read.getSession(id))?.recordedTracks).toEqual([]);

        yield* write(sessionStream(id), recorded(half));
        yield* write(sessionStream(id), recorded(cam));
        yield* write(sessionStream(id), recorded(micA));
        yield* write(sessionStream(id), recorded(game));

        // Every field comes back as written; `game` has no owner and must not gain a null one.
        expect((yield* read.getSession(id))?.recordedTracks).toEqual([game, cam, micA, half]);
        expect((yield* read.getSession(id))?.recordedTracks[0]).not.toHaveProperty("ownerUserId");
        expect((yield* read.getSession(other))?.recordedTracks).toEqual([elsewhere]);
        // Raw recordings are not the session's playable tracks.
        expect((yield* read.getSession(id))?.tracks).toEqual([]);
      }),
    ));

  it("keeps the recordings after the session is assembled, and assembled again", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const id = newId();
        const game = recording("Switch", "game", "20:00:01", "21:00:00");
        const mic = recording("Sam", "mic", "20:00:05", "21:00:00", "user-sam");
        const assembledGame: AssembledTrack = {
          trackId: game.trackId,
          kind: "game",
          label: "Switch",
          offset: 0,
          original: `sessions/${id}/original/game.mp4`,
          hasAudio: true,
        };
        const assembled = () =>
          coreEvents.make(
            SessionAssembled,
            { duration: 3599, referenceTrackId: game.trackId, tracks: [assembledGame] },
            { cause },
          );
        yield* write(sessionStream(id), started(id, "Friday", "20:00:00"), recorded(mic), recorded(game));
        yield* write(sessionStream(id), ended("21:00:00"), assembled());

        const ready = yield* read.getSession(id);
        expect(ready?.status).toBe("ready");
        expect(ready?.tracks).toEqual([assembledGame]);
        expect(ready?.recordedTracks).toEqual([game, mic]);

        // Assembling again replaces the assembled tracks only.
        yield* write(sessionStream(id), assembled());
        expect((yield* read.getSession(id))?.recordedTracks).toEqual([game, mic]);
      }),
    ));

  it("a deleted session takes its recordings with it, and leaves other sessions' alone", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const sql = yield* SqlClient;
        const gone = newId();
        const kept = newId();
        const keptTrack = recording("Kept", "game", "21:00:00", "21:30:00");
        yield* write(
          sessionStream(gone),
          started(gone, "Gone", "20:00:00"),
          recorded(recording("a", "game", "20:00:00", "20:30:00")),
          recorded(recording("b", "mic", "20:00:01", "20:30:00")),
        );
        yield* write(sessionStream(kept), started(kept, "Kept", "21:00:00"), recorded(keptTrack));
        const rowsOf = (sessionId: Id) =>
          sql<{ n: number }>`
            select count(*)::int as n from read_session_recordings where session_id = ${sessionId}`.pipe(
            Effect.map((rows) => rows[0]!.n),
          );
        expect(yield* rowsOf(gone)).toBe(2);

        yield* write(sessionStream(gone), deleted());
        expect(yield* read.getSession(gone)).toBeUndefined();
        // Not merely hidden behind the deleted session: the rows themselves are removed.
        expect(yield* rowsOf(gone)).toBe(0);
        expect((yield* read.getSession(kept))?.recordedTracks).toEqual([keptTrack]);
      }),
    ));
});

describe("matches", () => {
  it("a started match has no end until MatchEnded sets it", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const sessionId = newId();
        const matchId = newId();
        const plain = newId();
        yield* write(sessionStream(sessionId), started(sessionId, "Friday", "20:00:00"));
        yield* write(matchStream(matchId), matchStarted(matchId, sessionId, 12.5, "1v1"));

        const open = { id: matchId, sessionId, startedAt: 12.5, mode: "1v1" };
        expect(yield* read.getMatch(matchId)).toEqual(open);
        expect(yield* read.getMatch(matchId)).not.toHaveProperty("endedAt");
        expect((yield* read.getSession(sessionId))?.matches).toEqual([open]);

        // A match without a mode must not gain a null one. Ending the first must not end this one.
        yield* write(matchStream(plain), matchStarted(plain, sessionId, 400));
        yield* write(matchStream(matchId), matchEnded(190.25));

        const closed = { ...open, endedAt: 190.25 };
        expect(yield* read.getMatch(matchId)).toEqual(closed);
        expect(yield* read.getMatch(plain)).toEqual({ id: plain, sessionId, startedAt: 400 });
        expect((yield* read.getSession(sessionId))?.matches).toEqual([closed, { id: plain, sessionId, startedAt: 400 }]);
      }),
    ));

  it("lists a session's matches in order of start, and only that session's", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const [s1, s2] = [newId(), newId()];
        const [late, first, middle, tied, other] = [newId(), newId(), newId(), newId(), newId()];
        yield* write(sessionStream(s1), started(s1, "One", "20:00:00"));
        yield* write(sessionStream(s2), started(s2, "Two", "21:00:00"));
        // Written out of timeline order, as an offline detector run may do. 1000 after 300 also
        // shows the order is by number: as text "1000" would sort before "300".
        yield* write(matchStream(late), matchStarted(late, s1, 1000));
        yield* write(matchStream(first), matchStarted(first, s1, 0));
        yield* write(matchStream(other), matchStarted(other, s2, 5));
        yield* write(matchStream(middle), matchStarted(middle, s1, 300));
        // Same start as `middle`: log order decides.
        yield* write(matchStream(tied), matchStarted(tied, s1, 300));
        yield* write(matchStream(first), matchEnded(250));

        expect((yield* read.getSession(s1))?.matches.map((match) => match.id)).toEqual([first, middle, tied, late]);
        expect((yield* read.getSession(s2))?.matches.map((match) => match.id)).toEqual([other]);
      }),
    ));

  it("getMatch for an unknown id is undefined", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const sessionId = newId();
        const matchId = newId();
        yield* write(sessionStream(sessionId), started(sessionId, "Friday", "20:00:00"));
        yield* write(matchStream(matchId), matchStarted(matchId, sessionId, 1));
        expect(yield* read.getMatch(newId())).toBeUndefined();
        // A session id is not a match id.
        expect(yield* read.getMatch(sessionId)).toBeUndefined();
      }),
    ));

  it("a deleted session hides its matches, including one started after the delete", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const [gone, kept] = [newId(), newId()];
        const [matchOfGone, lateMatchOfGone, matchOfKept] = [newId(), newId(), newId()];
        yield* write(sessionStream(gone), started(gone, "Gone", "20:00:00"));
        yield* write(sessionStream(kept), started(kept, "Kept", "21:00:00"));
        yield* write(matchStream(matchOfGone), matchStarted(matchOfGone, gone, 10), matchEnded(20));
        yield* write(matchStream(matchOfKept), matchStarted(matchOfKept, kept, 10));
        expect(yield* read.getMatch(matchOfGone)).toBeDefined();

        yield* write(sessionStream(gone), deleted());
        expect(yield* read.getMatch(matchOfGone)).toBeUndefined();
        expect(yield* read.getSession(gone)).toBeUndefined();
        // A straggler (say, a detector still finishing) stays hidden too.
        yield* write(matchStream(lateMatchOfGone), matchStarted(lateMatchOfGone, gone, 30));
        expect(yield* read.getMatch(lateMatchOfGone)).toBeUndefined();

        expect(yield* read.getMatch(matchOfKept)).toEqual({ id: matchOfKept, sessionId: kept, startedAt: 10 });
        expect((yield* read.getSession(kept))?.matches).toHaveLength(1);
      }),
    ));
});

describe("sessions by status", () => {
  it("lists the sessions with each status oldest first, without deleted ones", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const assembled = () =>
          coreEvents.make(SessionAssembled, { duration: 60, referenceTrackId: newId(), tracks: [] }, { cause });
        // Written newest first, so "oldest first" cannot come from the order of writing.
        const make = (title: string, startedAt: string, ...then: ReadonlyArray<NewEvent>) => {
          const id = newId();
          return write(sessionStream(id), started(id, title, startedAt), ...then).pipe(Effect.as(id));
        };
        yield* make("recording late", "23:00:00");
        yield* make("ready late", "22:30:00", ended("22:40:00"), assembled());
        yield* make("assembling late", "22:00:00", ended("22:10:00"));
        yield* make("assembling deleted", "21:30:00", ended("21:40:00"), deleted());
        yield* make("ready deleted", "21:20:00", ended("21:25:00"), assembled(), deleted());
        yield* make("recording deleted", "21:10:00", deleted());
        yield* make("assembling early", "21:00:00", ended("21:05:00"));
        yield* make("ready early", "20:30:00", ended("20:40:00"), assembled());
        yield* make("recording early", "20:00:00");
        // Same start as "assembling early": the one written first comes first.
        yield* make("assembling tied", "21:00:00", ended("21:06:00"));

        const titles = (status: "recording" | "assembling" | "ready") =>
          read.listSessionsWithStatus(status).pipe(Effect.map((sessions) => sessions.map((session) => session.title)));
        expect(yield* titles("recording")).toEqual(["recording early", "recording late"]);
        expect(yield* titles("assembling")).toEqual(["assembling early", "assembling tied", "assembling late"]);
        expect(yield* titles("ready")).toEqual(["ready early", "ready late"]);

        // The records are whole session records, the same as the list gives.
        const all = yield* read.listSessions;
        for (const session of yield* read.listSessionsWithStatus("ready")) {
          expect(session).toEqual(all.find((candidate) => candidate.id === session.id));
          expect(session.duration).toBe(60);
        }
      }),
    ));

  it("is empty when no session has the status", () =>
    run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const id = newId();
        yield* write(sessionStream(id), started(id, "Friday", "20:00:00"));
        expect(yield* read.listSessionsWithStatus("assembling")).toEqual([]);
        expect(yield* read.listSessionsWithStatus("ready")).toEqual([]);
      }),
    ));
});

describe("upgrading a database from before recordings were kept", () => {
  it("the migration sends the sessions projection back over the log, so old recordings appear", () =>
    runWithLogAndDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const id = newId();
        const track = recording("Switch", "game", "20:00:01", "21:00:00");

        // A server that has already applied the whole log...
        const before = yield* Scope.make();
        const old = Context.get(
          yield* Layer.buildWithScope(readModelsPostgres({ pollInterval: "20 millis" }), before),
          ReadModels,
        );
        const seq = yield* appendTo(sessionStream(id), started(id, "Friday", "20:00:00"), recorded(track));
        yield* old.caughtUpTo(seq);
        yield* Scope.close(before, Exit.void);
        // ...put back to how the phase 2 schema left it: no recordings table, no matches tables,
        // the second migration (and those after it) not yet run, and the sessions checkpoint
        // already past `TrackRecorded`.
        yield* sql`drop table read_session_recordings, read_matches, read_match_states, read_smash_matches, read_match_cuts`;
        yield* sql`delete from projection_checkpoints where name in ('matches', 'smash', 'match-cuts')`;
        yield* sql`delete from projection_migrations where migration_id >= 2`;
        const checkpoint = yield* sql<{ last_seq: number }>`
          select last_seq::float8 as last_seq from projection_checkpoints where name = 'sessions'`;
        expect(checkpoint[0]?.last_seq).toBe(seq);

        // Starting the new server migrates and catches up by itself.
        yield* Effect.gen(function* () {
          const read = yield* ReadModels;
          yield* read.caughtUpTo(seq);
          const session = yield* read.getSession(id);
          expect(session?.title).toBe("Friday");
          expect(session?.recordedTracks).toEqual([track]);
          // The replay did not double anything up.
          expect(yield* read.listSessions).toHaveLength(1);
        }).pipe(Effect.provide(readModelsPostgres({ pollInterval: "20 millis" })));
      }),
    ));
});
