/**
 * The rules of a session's stream.
 *
 * A session is recording until it is ended, then ended until its tracks are
 * assembled, then assembled (ready to watch). Deleting closes the stream for
 * good.
 */
import {
  MarkerAdded,
  SessionAssembled,
  SessionDeleted,
  SessionEnded,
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
      /** Set once assembled. */
      readonly duration?: number;
    };

export type SessionCommand =
  | { readonly type: "start"; readonly sessionId: Id; readonly title: string; readonly startedAt: Date; readonly moduleId?: string | undefined }
  | {
      readonly type: "recordTrack";
      readonly trackId: Id;
      readonly kind: TrackKind;
      readonly label: string;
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
  | { readonly type: "rename"; readonly title: string }
  | { readonly type: "delete" };

export const initial: SessionState = { status: "absent" };

export const evolve = (state: SessionState, event: Fact): SessionState => {
  // Nothing follows a delete; if something did, it must not bring the session back.
  if (state.status === "deleted") return state;
  if (event.type === "SessionStarted") {
    // A second SessionStarted cannot be written by `decide`; ignore it rather than reset.
    if (state.status !== "absent") return state;
    return { status: "recording", title: event.payload.title, startedAt: event.payload.startedAt, trackFiles: new Map() };
  }
  if (state.status === "absent") return state;
  switch (event.type) {
    case "TrackRecorded":
      return { ...state, trackFiles: new Map(state.trackFiles).set(event.payload.trackId, event.payload.file) };
    case "SessionEnded":
      // An assembled session stays assembled.
      return state.status === "recording" ? { ...state, status: "ended" } : state;
    case "SessionAssembled":
      return { ...state, status: "assembled", duration: event.payload.duration };
    case "SessionRenamed":
      return { ...state, title: event.payload.title };
    case "SessionDeleted":
      return { status: "deleted" };
    default:
      // Markers, participants and feeds do not affect any decision.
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
    case "recordTrack": {
      if (state.status === "assembled") return reject("the session is already assembled");
      const known = state.trackFiles.get(command.trackId);
      if (known !== undefined) {
        // The recorder may report a finished file more than once.
        return known === command.file ? nothingToDo : reject("the track is already recorded with a different file");
      }
      const startedAt = toTimestamp(command.startedAt);
      const endedAt = toTimestamp(command.endedAt);
      if (startedAt === undefined || endedAt === undefined) return reject("the track's times are not valid dates");
      if (command.endedAt.getTime() < command.startedAt.getTime()) return reject("the track ends before it starts");
      return accept(
        draft(TrackRecorded, {
          trackId: command.trackId,
          kind: command.kind,
          ...(command.ownerUserId === undefined ? {} : { ownerUserId: command.ownerUserId }),
          label: command.label,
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
    case "rename":
      return command.title === state.title ? nothingToDo : accept(draft(SessionRenamed, { title: command.title }));
    case "delete":
      return accept(draft(SessionDeleted, {}));
  }
};

export const sessionLogic: Logic<SessionState, SessionCommand> = { initial, evolve, decide };
