/**
 * The rules of a session's stream.
 *
 * A session is recording until it is ended, then ended until its tracks are
 * assembled, then assembled (ready to watch). Deleting closes the stream for
 * good.
 */
import {
  FeedPublished,
  MarkerAdded,
  SessionAssembled,
  SessionDeleted,
  SessionEnded,
  SessionModuleSet,
  SessionReassembled,
  SessionRenamed,
  SessionStarted,
  TrackRecorded,
  type AssembledTrack,
  type Id,
  type Timestamp,
  type TrackKind,
} from "@smash-clips/core";
import { accept, draft, notFound, nothingToDo, reject, toTimestamp, type Decision, type Fact, type Logic } from "./decision.ts";

export type SessionState =
  /** The stream has no events. */
  | { readonly status: "absent" }
  | { readonly status: "deleted" }
  | {
      readonly status: "recording" | "ended" | "assembled";
      readonly title: string;
      readonly startedAt: Timestamp;
      /** Recorded track id to its file, to recognise the same track reported twice. */
      readonly trackFiles: ReadonlyMap<Id, string>;
      /**
       * Published feed id to what a recording of it needs. The recorder only
       * knows a finished file by its id, so the rest is looked up here.
       */
      readonly feeds: ReadonlyMap<Id, PublishedFeed>;
      /** Set once assembled. */
      readonly duration?: number;
      /** The game module, when the session has one. */
      readonly moduleId?: string;
    };

/** The part of a published feed that its recording inherits. */
export interface PublishedFeed {
  readonly kind: TrackKind;
  readonly label: string;
  readonly ownerUserId: string;
}

export type SessionCommand =
  | { readonly type: "start"; readonly sessionId: Id; readonly title: string; readonly startedAt: Date; readonly moduleId?: string | undefined }
  | {
      readonly type: "publishFeed";
      readonly feedId: Id;
      readonly kind: TrackKind;
      readonly ownerUserId: string;
      readonly ownerName: string;
      readonly label: string;
      /** The caller's clock, so that deciding stays free of it. */
      readonly publishedAt: Date;
    }
  | {
      readonly type: "recordTrack";
      readonly trackId: Id;
      /** `kind`, `label` and `ownerUserId` default to those of the feed published with this `trackId` as its id. */
      readonly kind?: TrackKind | undefined;
      readonly label?: string | undefined;
      readonly ownerUserId?: string | undefined;
      readonly startedAt: Date;
      readonly endedAt: Date;
      readonly file: string;
      readonly mimeType: string;
    }
  /** `markerId` is chosen by the caller, so that deciding stays free of randomness. */
  | { readonly type: "addMarker"; readonly markerId: Id; readonly at: number; readonly label: string; readonly source: "user" | "detector" | "seed" }
  | { readonly type: "end"; readonly endedAt: Date }
  | { readonly type: "assemble"; readonly duration: number; readonly referenceTrackId: Id; readonly tracks: ReadonlyArray<AssembledTrack> }
  /** An admin's "assemble it again": only an assembled session, and nothing but its tracks and length change. */
  | {
      readonly type: "reassemble";
      readonly requestedByUserId: string;
      readonly duration: number;
      readonly referenceTrackId: Id;
      readonly tracks: ReadonlyArray<AssembledTrack>;
    }
  | { readonly type: "rename"; readonly title: string }
  /** The night turned out to be a night of this game: its detector has reported in. */
  | { readonly type: "setModule"; readonly moduleId: string }
  | { readonly type: "delete" };

export const initial: SessionState = { status: "absent" };

export const evolve = (state: SessionState, event: Fact): SessionState => {
  // Nothing follows a delete; if something did, it must not bring the session back.
  if (state.status === "deleted") return state;
  if (event.type === "SessionStarted") {
    // A second SessionStarted cannot be written by `decide`; ignore it rather than reset.
    if (state.status !== "absent") return state;
    return {
      status: "recording",
      title: event.payload.title,
      startedAt: event.payload.startedAt,
      trackFiles: new Map(),
      feeds: new Map(),
      ...(event.payload.moduleId === undefined ? {} : { moduleId: event.payload.moduleId }),
    };
  }
  if (state.status === "absent") return state;
  switch (event.type) {
    case "FeedPublished": {
      // `decide` never records a feed id twice; if the log has one anyway, the first stands.
      if (state.feeds.has(event.payload.feedId)) return state;
      const { feedId, kind, label, ownerUserId } = event.payload;
      return { ...state, feeds: new Map(state.feeds).set(feedId, { kind, label, ownerUserId }) };
    }
    case "TrackRecorded":
      return { ...state, trackFiles: new Map(state.trackFiles).set(event.payload.trackId, event.payload.file) };
    case "SessionEnded":
      // An assembled session stays assembled.
      return state.status === "recording" ? { ...state, status: "ended" } : state;
    case "SessionAssembled":
      return { ...state, status: "assembled", duration: event.payload.duration };
    case "SessionReassembled":
      return state.status === "assembled" ? { ...state, duration: event.payload.duration } : state;
    case "SessionRenamed":
      return { ...state, title: event.payload.title };
    case "SessionModuleSet":
      return { ...state, moduleId: event.payload.moduleId };
    case "SessionDeleted":
      return { status: "deleted" };
    default:
      // Markers and participants do not affect any decision.
      return state;
  }
};

export const decide = (state: SessionState, command: SessionCommand): Decision => {
  if (command.type === "start") {
    if (state.status === "deleted") return reject("the session was deleted");
    if (state.status !== "absent") return reject("the session already exists");
    const startedAt = toTimestamp(command.startedAt);
    if (startedAt === undefined) return reject("startedAt is not a valid date");
    return accept(
      draft(SessionStarted, {
        sessionId: command.sessionId,
        title: command.title,
        startedAt,
        ...(command.moduleId === undefined ? {} : { moduleId: command.moduleId }),
      }),
    );
  }

  if (state.status === "absent") return notFound;
  if (state.status === "deleted") {
    // Deleting something already deleted is what the caller wanted.
    return command.type === "delete" ? nothingToDo : notFound;
  }

  switch (command.type) {
    case "publishFeed": {
      // Checked before the session's status: the room may report a feed more
      // than once, and a late repeat of one already recorded is not an error.
      if (state.feeds.has(command.feedId)) return nothingToDo;
      if (state.status !== "recording") return reject("the session has already ended");
      const publishedAt = toTimestamp(command.publishedAt);
      if (publishedAt === undefined) return reject("publishedAt is not a valid date");
      return accept(
        draft(FeedPublished, {
          feedId: command.feedId,
          kind: command.kind,
          ownerUserId: command.ownerUserId,
          ownerName: command.ownerName,
          label: command.label,
          publishedAt,
        }),
      );
    }
    case "recordTrack": {
      // Still accepted after the end: recordings finish a few seconds after the room closes.
      if (state.status === "assembled") return reject("the session is already assembled");
      const known = state.trackFiles.get(command.trackId);
      if (known !== undefined) {
        // The recorder may report a finished file more than once.
        return known === command.file ? nothingToDo : reject("the track is already recorded with a different file");
      }
      // What the command says wins; the feed fills in what it leaves out.
      const feed = state.feeds.get(command.trackId);
      const kind = command.kind ?? feed?.kind;
      const label = command.label ?? feed?.label;
      const ownerUserId = command.ownerUserId ?? feed?.ownerUserId;
      if (kind === undefined || label === undefined) {
        return reject("the track has no kind or label, and no feed was published with its id to take them from");
      }
      const startedAt = toTimestamp(command.startedAt);
      const endedAt = toTimestamp(command.endedAt);
      if (startedAt === undefined || endedAt === undefined) return reject("the track's times are not valid dates");
      if (command.endedAt.getTime() < command.startedAt.getTime()) return reject("the track ends before it starts");
      return accept(
        draft(TrackRecorded, {
          trackId: command.trackId,
          kind,
          ...(ownerUserId === undefined ? {} : { ownerUserId }),
          label,
          startedAt,
          endedAt,
          file: command.file,
          mimeType: command.mimeType,
        }),
      );
    }
    case "addMarker": {
      // Until the session is assembled its length is unknown, so any time is accepted.
      if (state.duration !== undefined && command.at > state.duration) {
        return reject("the marker is past the end of the session");
      }
      return accept(
        draft(MarkerAdded, { markerId: command.markerId, at: command.at, label: command.label, source: command.source }),
      );
    }
    case "end": {
      if (state.status !== "recording") return reject("the session has already ended");
      const endedAt = toTimestamp(command.endedAt);
      if (endedAt === undefined) return reject("endedAt is not a valid date");
      if (command.endedAt.getTime() < Date.parse(state.startedAt)) return reject("the session ends before it starts");
      return accept(draft(SessionEnded, { endedAt }));
    }
    case "assemble": {
      if (state.status === "recording") return reject("the session has not ended");
      if (state.status === "assembled") return reject("the session is already assembled");
      const ids = command.tracks.map((track) => track.trackId);
      if (new Set(ids).size !== ids.length) return reject("a track is listed twice");
      if (!ids.includes(command.referenceTrackId)) return reject("the reference track is not among the tracks");
      return accept(
        draft(SessionAssembled, {
          duration: command.duration,
          referenceTrackId: command.referenceTrackId,
          tracks: command.tracks,
        }),
      );
    }
    case "reassemble": {
      if (state.status !== "assembled") return reject("only an assembled session can be assembled again");
      const ids = command.tracks.map((track) => track.trackId);
      if (ids.length === 0) return reject("a session needs a track");
      if (new Set(ids).size !== ids.length) return reject("a track is listed twice");
      if (!ids.includes(command.referenceTrackId)) return reject("the reference track is not among the tracks");
      return accept(
        draft(SessionReassembled, {
          requestedByUserId: command.requestedByUserId,
          duration: command.duration,
          referenceTrackId: command.referenceTrackId,
          tracks: command.tracks,
        }),
      );
    }
    case "rename":
      return command.title === state.title ? nothingToDo : accept(draft(SessionRenamed, { title: command.title }));
    case "setModule":
      if (state.moduleId === command.moduleId) return nothingToDo;
      // One night, one game. A second game's detector reporting on the same night is a mistake somewhere.
      if (state.moduleId !== undefined) return reject(`the session already belongs to the module "${state.moduleId}"`);
      return accept(draft(SessionModuleSet, { moduleId: command.moduleId }));
    case "delete":
      return accept(draft(SessionDeleted, {}));
  }
};

export const sessionLogic: Logic<SessionState, SessionCommand> = { initial, evolve, decide };
