/**
 * The rules of a clip's stream.
 *
 * A clip is requested (rendering), then either rendered (ready) or failed.
 * Its title and visibility can change at any point until it is deleted.
 */
import {
  ClipDeleted,
  ClipFailed,
  ClipRendered,
  ClipRenamed,
  ClipRequested,
  ClipVisibilityChanged,
  type ClipLayout,
  type Id,
} from "@smash-clips/core";
import { accept, draft, notFound, nothingToDo, reject, toTimestamp, type Decision, type Fact, type Logic } from "./decision.ts";

/** The longest clip that may be requested, in seconds. */
export const MAX_CLIP_SECONDS = 600;

export type ClipState =
  /** The stream has no events. */
  | { readonly status: "absent" }
  | { readonly status: "deleted" }
  | { readonly status: "rendering" | "ready" | "failed"; readonly title: string; readonly public: boolean };

export type ClipCommand =
  | {
      readonly type: "request";
      readonly clipId: Id;
      readonly sessionId: Id;
      readonly title: string;
      readonly start: number;
      readonly end: number;
      readonly layout: ClipLayout;
      readonly requestedByUserId: string;
      /** The caller's clock, so that deciding stays free of it. */
      readonly requestedAt: Date;
    }
  | { readonly type: "complete"; readonly file: string; readonly duration: number; readonly sizeBytes: number; readonly width: number; readonly height: number }
  | { readonly type: "fail"; readonly reason: string }
  | { readonly type: "rename"; readonly title: string }
  | { readonly type: "setVisibility"; readonly public: boolean }
  | { readonly type: "delete" };

export const initial: ClipState = { status: "absent" };

export const evolve = (state: ClipState, event: Fact): ClipState => {
  // Nothing follows a delete; if something did, it must not bring the clip back.
  if (state.status === "deleted") return state;
  if (event.type === "ClipRequested") {
    if (state.status !== "absent") return state;
    // A clip's share link is private until someone opens it up.
    return { status: "rendering", title: event.payload.title, public: false };
  }
  if (state.status === "absent") return state;
  switch (event.type) {
    case "ClipRendered":
      return { ...state, status: "ready" };
    case "ClipFailed":
      return { ...state, status: "failed" };
    case "ClipRenamed":
      return { ...state, title: event.payload.title };
    case "ClipVisibilityChanged":
      return { ...state, public: event.payload.public };
    case "ClipDeleted":
      return { status: "deleted" };
    default:
      return state;
  }
};

export const decide = (state: ClipState, command: ClipCommand): Decision => {
  if (command.type === "request") {
    if (state.status === "deleted") return reject("the clip was deleted");
    if (state.status !== "absent") return reject("the clip already exists");
    // Written so that a NaN on either side is rejected too.
    if (!(command.end > command.start)) return reject("the clip must end after it starts");
    if (!(command.end - command.start <= MAX_CLIP_SECONDS)) {
      return reject(`a clip can be at most ${MAX_CLIP_SECONDS / 60} minutes long`);
    }
    const requestedAt = toTimestamp(command.requestedAt);
    if (requestedAt === undefined) return reject("requestedAt is not a valid date");
    return accept(
      draft(ClipRequested, {
        clipId: command.clipId,
        sessionId: command.sessionId,
        title: command.title,
        start: command.start,
        end: command.end,
        layout: command.layout,
        requestedByUserId: command.requestedByUserId,
        requestedAt,
      }),
    );
  }

  if (state.status === "absent") return notFound;
  if (state.status === "deleted") {
    // Deleting something already deleted is what the caller wanted.
    return command.type === "delete" ? nothingToDo : notFound;
  }

  switch (command.type) {
    case "complete":
      if (state.status !== "rendering") return reject(`the clip is not rendering (it is ${state.status})`);
      return accept(
        draft(ClipRendered, {
          file: command.file,
          duration: command.duration,
          sizeBytes: command.sizeBytes,
          width: command.width,
          height: command.height,
        }),
      );
    case "fail":
      if (state.status !== "rendering") return reject(`the clip is not rendering (it is ${state.status})`);
      return accept(draft(ClipFailed, { reason: command.reason }));
    case "rename":
      return command.title === state.title ? nothingToDo : accept(draft(ClipRenamed, { title: command.title }));
    case "setVisibility":
      return command.public === state.public ? nothingToDo : accept(draft(ClipVisibilityChanged, { public: command.public }));
    case "delete":
      return accept(draft(ClipDeleted, {}));
  }
};

export const clipLogic: Logic<ClipState, ClipCommand> = { initial, evolve, decide };
