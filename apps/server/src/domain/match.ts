/**
 * The rules of a match's stream, as far as a person's commands go.
 *
 * A match is started and then ended, once each, and can be corrected at any
 * time after it exists. Its times are seconds on its session's timeline.
 *
 * A detector writes to the same streams by another road: a game module's
 * rules decide its events (`apps/server/src/detection`), not this file.
 */
import { MatchCorrected, MatchEnded, MatchStarted, type Id } from "@smash-clips/core";
import { accept, draft, notFound, reject, type Decision, type Fact, type Logic } from "./decision.ts";

export type MatchState =
  /** The stream has no events. */
  | { readonly status: "absent" }
  | { readonly status: "started" | "ended"; readonly startedAt: number };

export type MatchCommand =
  | { readonly type: "start"; readonly matchId: Id; readonly sessionId: Id; readonly startedAt: number; readonly mode?: string | undefined }
  | { readonly type: "end"; readonly endedAt: number }
  /** "Fix this match". `fields` are checked by whoever knows what they mean: the core's by `matchRuns.ts`, a module's by the module. */
  | { readonly type: "correct"; readonly correctedByUserId: string; readonly fields: Readonly<Record<string, unknown>> };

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
  if (command.type === "correct") {
    if (Object.keys(command.fields).length === 0) return reject("the correction changes nothing");
    return accept({ definition: MatchCorrected, payload: { correctedByUserId: command.correctedByUserId, fields: command.fields } });
  }
  if (state.status === "ended") return reject("the match has already ended");
  // Written so that a NaN is rejected too.
  if (!(command.endedAt > state.startedAt)) return reject("the match must end after it starts");
  // No outcome: a person ending a match by hand does not say who won.
  return accept(draft(MatchEnded, { endedAt: command.endedAt }));
};

export const matchLogic: Logic<MatchState, MatchCommand> = { initial, evolve, decide };
