/**
 * Sessions with their raw recordings, assembled tracks and markers.
 *
 * A session has two kinds of track. `TrackRecorded` adds a raw recording
 * (`recordedTracks`): what assembly works from, kept after assembly so it can
 * be done again. `SessionAssembled` lists the finished tracks (`tracks`),
 * which is what the viewer plays; a session has none until then.
 */
import { coreEvents, type AssembledTrack, type Id, type Marker } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { RecordedTrack, SessionDetailRecord, SessionRecord } from "../services/ReadModels.ts";
import { entityId } from "./entityId.ts";
import { listMatches } from "./matches.ts";
import { defineProjection } from "./Projection.ts";


/** An assembly's tracks and length become the session's, replacing whatever an earlier one said. */
const replaceTracks = (
  event: { readonly streamId: string; readonly type: string; readonly payload: { readonly duration: number; readonly tracks: ReadonlyArray<AssembledTrack> } },
  status: "ready",
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const sessionId = yield* entityId(event, "session");
    yield* sql`update read_sessions set status = ${status}, duration = ${event.payload.duration} where id = ${sessionId}`;
    // A session assembled again replaces its tracks.
    yield* sql`delete from read_session_tracks where session_id = ${sessionId}`;
    for (const [position, track] of event.payload.tracks.entries()) {
      yield* sql`
        insert into read_session_tracks
          (session_id, position, track_id, kind, label, owner_user_id, offset_seconds,
           original, preview, width, height, fps, has_audio)
        values
          (${sessionId}, ${position}, ${track.trackId}, ${track.kind}, ${track.label},
           ${track.ownerUserId ?? null}, ${track.offset}, ${track.original}, ${track.preview ?? null},
           ${track.width ?? null}, ${track.height ?? null}, ${track.fps ?? null}, ${track.hasAudio})`;
    }
  });

export const sessionsProjection = defineProjection(coreEvents, {
  name: "sessions",
  tables: ["read_sessions", "read_session_recordings", "read_session_tracks", "read_session_markers"],
  handlers: {
    SessionStarted: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const { sessionId, title, startedAt, moduleId } = event.payload;
        yield* sql`
          insert into read_sessions (id, title, started_at, status, module_id, seq)
          values (${sessionId}, ${title}, ${startedAt}, 'recording', ${moduleId ?? null}, ${event.globalSeq})
          on conflict (id) do nothing`;
      }),

    TrackRecorded: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const sessionId = yield* entityId(event, "session");
        const track = event.payload;
        yield* sql`
          insert into read_session_recordings
            (session_id, track_id, kind, label, owner_user_id, started_at, ended_at, file, mime_type, seq)
          values
            (${sessionId}, ${track.trackId}, ${track.kind}, ${track.label}, ${track.ownerUserId ?? null},
             ${track.startedAt}, ${track.endedAt}, ${track.file}, ${track.mimeType}, ${event.globalSeq})
          on conflict (session_id, track_id) do nothing`;
      }),

    MarkerAdded: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const sessionId = yield* entityId(event, "session");
        const { markerId, at, label, source } = event.payload;
        yield* sql`
          insert into read_session_markers (marker_id, session_id, at_seconds, label, source, seq)
          values (${markerId}, ${sessionId}, ${at}, ${label}, ${source}, ${event.globalSeq})
          on conflict (marker_id) do nothing`;
      }),

    SessionEnded: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const sessionId = yield* entityId(event, "session");
        yield* sql`update read_sessions set status = 'assembling' where id = ${sessionId}`;
      }),

    SessionAssembled: (event) => replaceTracks(event, "ready"),
    // Assembled again by an admin: the same, and the session stays ready. Markers and matches are not touched.
    SessionReassembled: (event) => replaceTracks(event, "ready"),

    SessionRenamed: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const sessionId = yield* entityId(event, "session");
        yield* sql`update read_sessions set title = ${event.payload.title} where id = ${sessionId}`;
      }),

    SessionModuleSet: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const sessionId = yield* entityId(event, "session");
        yield* sql`update read_sessions set module_id = ${event.payload.moduleId} where id = ${sessionId}`;
      }),

    SessionDeleted: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        const sessionId = yield* entityId(event, "session");
        // The row stays, flagged, so the clip reads can hide the session's clips.
        yield* sql`update read_sessions set deleted = true where id = ${sessionId}`;
        yield* sql`delete from read_session_recordings where session_id = ${sessionId}`;
        yield* sql`delete from read_session_tracks where session_id = ${sessionId}`;
        yield* sql`delete from read_session_markers where session_id = ${sessionId}`;
      }),
  },
});

interface SessionRow {
  readonly id: string;
  readonly title: string;
  readonly started_at: string;
  readonly status: SessionRecord["status"];
  readonly duration: number | null;
  readonly module_id: string | null;
  readonly clip_count: number;
}

const toSession = (row: SessionRow): SessionRecord => ({
  // Ids in these tables were checked when their events were written.
  id: row.id as Id,
  title: row.title,
  startedAt: row.started_at,
  status: row.status,
  ...(row.duration === null ? {} : { duration: row.duration }),
  ...(row.module_id === null ? {} : { moduleId: row.module_id }),
  clipCount: row.clip_count,
});

interface TrackRow {
  readonly track_id: string;
  readonly kind: AssembledTrack["kind"];
  readonly label: string;
  readonly owner_user_id: string | null;
  readonly offset_seconds: number;
  readonly original: string;
  readonly preview: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly fps: number | null;
  readonly has_audio: boolean;
}

const toTrack = (row: TrackRow): AssembledTrack => ({
  trackId: row.track_id as Id,
  kind: row.kind,
  label: row.label,
  ...(row.owner_user_id === null ? {} : { ownerUserId: row.owner_user_id }),
  offset: row.offset_seconds,
  original: row.original,
  ...(row.preview === null ? {} : { preview: row.preview }),
  ...(row.width === null ? {} : { width: row.width }),
  ...(row.height === null ? {} : { height: row.height }),
  ...(row.fps === null ? {} : { fps: row.fps }),
  hasAudio: row.has_audio,
});

interface RecordingRow {
  readonly track_id: string;
  readonly kind: RecordedTrack["kind"];
  readonly label: string;
  readonly owner_user_id: string | null;
  readonly started_at: string;
  readonly ended_at: string;
  readonly file: string;
  readonly mime_type: string;
}

const toRecordedTrack = (row: RecordingRow): RecordedTrack => ({
  trackId: row.track_id as Id,
  kind: row.kind,
  label: row.label,
  ...(row.owner_user_id === null ? {} : { ownerUserId: row.owner_user_id }),
  startedAt: row.started_at,
  endedAt: row.ended_at,
  file: row.file,
  mimeType: row.mime_type,
});

/**
 * `clipCount` is counted at read time from the clips projection's table: a
 * deleted clip has no row there, so it stops counting by itself.
 */
const selectSessions = (
  sql: SqlClient,
  where: { readonly id?: Id; readonly status?: SessionRecord["status"] } = {},
  order: "newest first" | "oldest first" = "newest first",
) => sql<SessionRow>`
  select s.id, s.title, s.started_at, s.status, s.duration, s.module_id,
         (select count(*)::int from read_clips c where c.session_id = s.id) as clip_count
  from read_sessions s
  where not s.deleted
    ${where.id === undefined ? sql`` : sql`and s.id = ${where.id}`}
    ${where.status === undefined ? sql`` : sql`and s.status = ${where.status}`}
  order by ${
    order === "newest first"
      ? sql`s.started_at::timestamptz desc, s.seq desc`
      : sql`s.started_at::timestamptz asc, s.seq asc`
  }`;

export const listSessions = (sql: SqlClient): Effect.Effect<ReadonlyArray<SessionRecord>, SqlError> =>
  selectSessions(sql).pipe(Effect.map((rows) => rows.map(toSession)));

/** Oldest first: the order a worker should take them in, e.g. sessions waiting to be assembled. */
export const listSessionsWithStatus = (
  sql: SqlClient,
  status: SessionRecord["status"],
): Effect.Effect<ReadonlyArray<SessionRecord>, SqlError> =>
  selectSessions(sql, { status }, "oldest first").pipe(Effect.map((rows) => rows.map(toSession)));

export const getSession = (sql: SqlClient, id: Id): Effect.Effect<SessionDetailRecord | undefined, SqlError> =>
  // One transaction, so the session and everything listed under it are from the same moment.
  sql.withTransaction(
    Effect.gen(function* () {
      const [session] = yield* selectSessions(sql, { id });
      if (!session) return undefined;
      const tracks = yield* sql<TrackRow>`
        select track_id, kind, label, owner_user_id, offset_seconds, original, preview, width, height, fps, has_audio
        from read_session_tracks where session_id = ${id} order by position`;
      const markers = yield* sql<{ marker_id: string; at_seconds: number; label: string; source: Marker["source"] }>`
        select marker_id, at_seconds, label, source
        from read_session_markers where session_id = ${id} order by at_seconds, seq`;
      const recordings = yield* sql<RecordingRow>`
        select track_id, kind, label, owner_user_id, started_at, ended_at, file, mime_type
        from read_session_recordings where session_id = ${id} order by started_at::timestamptz, seq`;
      // From the matches projection's table, which may be a moment ahead of or behind this one.
      const matches = yield* listMatches(sql, id);
      return {
        ...toSession(session),
        tracks: tracks.map(toTrack),
        markers: markers.map(
          (row): Marker => ({ markerId: row.marker_id as Id, at: row.at_seconds, label: row.label, source: row.source }),
        ),
        matches,
        recordedTracks: recordings.map(toRecordedTrack),
      };
    }),
  );
