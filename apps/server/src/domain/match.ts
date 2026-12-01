/**
 * The rules of a match's stream.
 *
 * A match is started and then ended, once each. Its times are seconds on its
 * session's timeline. For now a person starts and ends matches by hand; the
 * detectors that will also write here arrive with the game modules.
 */
import { MatchEnded, MatchStarted, type Id } from "@smash-clips/core";
import { accept, draft, notFound, reject, type Decision, type Fact, type Logic } from "./decision.ts";

export type MatchState =
  /** The stream has no events. */
  | { readonly status: "absent" }
  | { readonly status: "started" | "ended"; readonly startedAt: number };

export type MatchCommand =
  | { readonly type: "start"; readonly matchId: Id; readonly sessionId: Id; readonly startedAt: number; readonly mode?: string | undefined }
  | { readonly type: "end"; readonly endedAt: number };

export const initial: MatchState = { status: "absent" };

export const evolve = (state: MatchState, event: Fact): MatchState => {
  if (event.type === "MatchStarted") {
    // A second MatchStarted cannot be written by `decide`; ignore it rather than reset.
    if (state.status !== "absent") return state;
    return { status: "started", startedAt: event.payload.startedAt };
  }
  if (state.status === "absent") return state;
  if (event.type === "MatchEnded") return { ...state, status: "ended" };
  // Identified players and corrections do not affect any decision.
  return state;
};

export const decide = (state: MatchState, command: MatchCommand): Decision => {
  if (command.type === "start") {
    if (state.status !== "absent") return reject("the match already exists");
    // Written so that a NaN is rejected too.
    if (!(command.startedAt >= 0)) return reject("the match cannot start before the session does");
    return accept(
      draft(MatchStarted, {
        matchId: command.matchId,
        sessionId: command.sessionId,
        startedAt: command.startedAt,
        ...(command.mode === undefined ? {} : { mode: command.mode }),
      }),
    );
  }

  if (state.status === "absent") return notFound;
  if (state.status === "ended") return reject("the match has already ended");
  // Written so that a NaN is rejected too.
  if (!(command.endedAt > state.startedAt)) return reject("the match must end after it starts");
  // No outcome: a person ending a match by hand does not say who won.
  return accept(draft(MatchEnded, { endedAt: command.endedAt }));
};

export const matchLogic: Logic<MatchState, MatchCommand> = { initial, evolve, decide };
