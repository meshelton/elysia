/**
 * What the API returns: the read side, shared by the server and the web app.
 * Everything here is built from the event log by projections.
 */
import * as Schema from "effect/Schema";
import { ClipLayout } from "./events/clip.ts";
import { Seconds, Timestamp, Title, TrackKind } from "./events/common.ts";
import { Id } from "./ids.ts";

/**
 * - admin: sessions, deletes, renames, invites.
 * - member: everything else.
 * - guest: joins one live room through a one-time link; no archive access.
 */
export const Role = Schema.Literals(["admin", "member", "guest"]);
export type Role = typeof Role.Type;

export const User = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  email: Schema.String,
  role: Role,
  /** The player this user owns. */
  playerId: Schema.optionalKey(Id),
});
export type User = typeof User.Type;

export const SessionStatus = Schema.Literals(["recording", "assembling", "ready"]);

export const SessionSummary = Schema.Struct({
  id: Id,
  title: Title,
  startedAt: Timestamp,
  status: SessionStatus,
  /** Present once the session is ready. */
  duration: Schema.optionalKey(Seconds),
  moduleId: Schema.optionalKey(Schema.String),
  clipCount: Schema.Int,
});
export type SessionSummary = typeof SessionSummary.Type;

/** A track as the viewer needs it. URLs are short-lived links into the bucket. */
export const TrackView = Schema.Struct({
  trackId: Id,
  kind: TrackKind,
  label: Schema.String,
  offset: Schema.Finite,
  previewUrl: Schema.optionalKey(Schema.String),
  width: Schema.optionalKey(Schema.Int),
  height: Schema.optionalKey(Schema.Int),
  fps: Schema.optionalKey(Schema.Finite),
  hasAudio: Schema.Boolean,
});
export type TrackView = typeof TrackView.Type;

export const Marker = Schema.Struct({
  markerId: Id,
  at: Seconds,
  label: Schema.String,
  source: Schema.Literals(["user", "detector", "seed"]),
});
export type Marker = typeof Marker.Type;

export const ClipStatus = Schema.Literals(["rendering", "ready", "failed"]);

export const ClipSummary = Schema.Struct({
  id: Id,
  sessionId: Id,
  title: Title,
  status: ClipStatus,
  start: Seconds,
  end: Seconds,
  /** True when the share link works without signing in. */
  public: Schema.Boolean,
  createdAt: Timestamp,
  createdByUserId: Schema.String,
  /** Present once rendered: a short-lived link to the file, for playing it. */
  url: Schema.optionalKey(Schema.String),
  /**
   * Present once rendered: a short-lived link that makes the browser save the
   * file under the clip's title. A plain link to the bucket would open it in
   * the tab instead, because the bucket is on another origin.
   */
  downloadUrl: Schema.optionalKey(Schema.String),
  sizeBytes: Schema.optionalKey(Schema.Int),
  /** Present when rendering failed. */
  failure: Schema.optionalKey(Schema.String),
});
export type ClipSummary = typeof ClipSummary.Type;

/** One game within a session. Started by the "new match" button or, later, by a detector. */
export const Match = Schema.Struct({
  id: Id,
  sessionId: Id,
  /** Seconds on the session's timeline. */
  startedAt: Seconds,
  /** Absent while the match is still being played. */
  endedAt: Schema.optionalKey(Seconds),
  mode: Schema.optionalKey(Schema.String),
  /**
   * The match cut into a file of its own while its night was still going
   * (`MatchCutMade`): a short-lived link to it, and the stretch of the
   * session's timeline it holds. Absent until there is one.
   */
  cut: Schema.optionalKey(Schema.Struct({ url: Schema.String, from: Seconds, to: Seconds })),
});
export type Match = typeof Match.Type;

/** What the public share page gets: enough to watch a clip, and nothing about who or where it came from. */
export const PublicClip = Schema.Struct({
  id: Id,
  title: Title,
  status: ClipStatus,
  url: Schema.optionalKey(Schema.String),
  downloadUrl: Schema.optionalKey(Schema.String),
});
export type PublicClip = typeof PublicClip.Type;

export const SessionDetail = Schema.Struct({
  ...SessionSummary.fields,
  tracks: Schema.Array(TrackView),
  markers: Schema.Array(Marker),
  /** In order of start time. */
  matches: Schema.Array(Match),
  clips: Schema.Array(ClipSummary),
  /**
   * Moments the session's game module thinks are worth a clip (a KO, a
   * death), in time order. Empty for a session with no module.
   */
  highlights: Schema.Array(
    Schema.Struct({
      at: Seconds,
      label: Schema.String,
      /** The tracks worth showing, e.g. the cameras of the players involved. Empty: all of them. */
      trackIds: Schema.Array(Id),
    }),
  ),
});
export type SessionDetail = typeof SessionDetail.Type;

/** The body of a clip request. The server adds the id, the session and who asked. */
export const ClipRequest = Schema.Struct({
  title: Title,
  start: Seconds,
  end: Seconds,
  layout: ClipLayout,
});
export type ClipRequest = typeof ClipRequest.Type;

export const MarkerRequest = Schema.Struct({
  at: Seconds,
  label: Schema.String.check(Schema.isMaxLength(100)),
});

/** Storage used, for the admin page. */
export const AdminOverview = Schema.Struct({
  totalBytes: Schema.Int,
  sessions: Schema.Array(
    Schema.Struct({
      id: Id,
      title: Title,
      startedAt: Timestamp,
      sizeBytes: Schema.Int,
      clips: Schema.Array(Schema.Struct({ id: Id, title: Title, sizeBytes: Schema.Int })),
    }),
  ),
});
export type AdminOverview = typeof AdminOverview.Type;

/**
 * One run of a durable workflow (a clip's render, a night's assembly), for
 * the admin. `workflow` and `executionId` together name it.
 */
export const WorkflowRun = Schema.Struct({
  workflow: Schema.String,
  executionId: Schema.String,
  /** What the run is about, as JSON: `{"clipId":"…"}`. */
  subject: Schema.String,
  /**
   * `running`: a step is at work (or waits for the server to start again).
   * `waiting`: waiting on purpose, for a timer or another run.
   * `failed`: a step failed; the run waits for an admin.
   */
  status: Schema.Literals(["running", "waiting", "failed", "done", "abandoned"]),
  /** How a finished run ended, or why a failed one failed. */
  detail: Schema.optionalKey(Schema.String),
  /** The step most recently started. */
  lastStep: Schema.optionalKey(Schema.String),
  startedAt: Timestamp,
  updatedAt: Timestamp,
});
export type WorkflowRun = typeof WorkflowRun.Type;

/** The newest runs, and how far each trigger has read the event log (`head` is the log's end). */
export const WorkflowOverview = Schema.Struct({
  runs: Schema.Array(WorkflowRun),
  triggers: Schema.Array(
    Schema.Struct({ name: Schema.String, eventType: Schema.String, position: Schema.Int, head: Schema.Int }),
  ),
});
export type WorkflowOverview = typeof WorkflowOverview.Type;

/** What came of continuing, abandoning or restarting a run. `message` says why not, when `ok` is false. */
export const WorkflowAction = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.optionalKey(Schema.String),
  run: Schema.optionalKey(WorkflowRun),
});
export type WorkflowAction = typeof WorkflowAction.Type;

/** A sign-up link. New accounts need one, so strangers cannot register. */
export const Invite = Schema.Struct({
  id: Schema.String,
  role: Role,
  createdAt: Timestamp,
  expiresAt: Timestamp,
  /** Set once someone has signed up with it. */
  usedByUserId: Schema.optionalKey(Schema.String),
});
export type Invite = typeof Invite.Type;

