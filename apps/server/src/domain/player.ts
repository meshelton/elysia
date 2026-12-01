/**
 * The rules of a player's stream.
 *
 * A player is registered once, collects in-game names, and may finally be
 * merged into another player. A merged player's stream accepts nothing more:
 * its history now belongs to the other player.
 */
import { OnlineNameLinked, PlayerMerged, PlayerRegistered, type Id } from "@smash-clips/core";
import { accept, draft, notFound, nothingToDo, reject, type Decision, type Fact, type Logic } from "./decision.ts";

export type PlayerState =
  /** The stream has no events. */
  | { readonly status: "absent" }
  | { readonly status: "merged"; readonly intoPlayerId: Id }
  | {
      readonly status: "active";
      readonly playerId: Id;
      /** Linked names, as `nameKey(moduleId, name)`. */
      readonly names: ReadonlySet<string>;
    };

export type PlayerCommand =
  | { readonly type: "register"; readonly playerId: Id; readonly displayName: string; readonly userId?: string | undefined }
  | { readonly type: "linkOnlineName"; readonly name: string; readonly moduleId: string }
  | { readonly type: "merge"; readonly intoPlayerId: Id };

/** The same name in two games is two different names. JSON keeps the pair unambiguous. */
const nameKey = (moduleId: string, name: string): string => JSON.stringify([moduleId, name]);

export const initial: PlayerState = { status: "absent" };

export const evolve = (state: PlayerState, event: Fact): PlayerState => {
  if (state.status === "merged") return state;
  if (event.type === "PlayerRegistered") {
    if (state.status !== "absent") return state;
    return { status: "active", playerId: event.payload.playerId, names: new Set() };
  }
  if (state.status === "absent") return state;
  switch (event.type) {
    case "OnlineNameLinked":
      return { ...state, names: new Set(state.names).add(nameKey(event.payload.moduleId, event.payload.name)) };
    case "PlayerMerged":
      return { status: "merged", intoPlayerId: event.payload.intoPlayerId };
    default:
      return state;
  }
};

export const decide = (state: PlayerState, command: PlayerCommand): Decision => {
  if (state.status === "merged") return reject("the player was merged into another player");

  if (command.type === "register") {
    if (state.status !== "absent") return reject("the player is already registered");
    return accept(
      draft(PlayerRegistered, {
        playerId: command.playerId,
        displayName: command.displayName,
        ...(command.userId === undefined ? {} : { userId: command.userId }),
      }),
    );
  }

  if (state.status === "absent") return notFound;

  switch (command.type) {
    case "linkOnlineName":
      return state.names.has(nameKey(command.moduleId, command.name))
        ? nothingToDo
        : accept(draft(OnlineNameLinked, { name: command.name, moduleId: command.moduleId }));
    case "merge":
      if (command.intoPlayerId === state.playerId) return reject("a player cannot be merged into itself");
      return accept(draft(PlayerMerged, { intoPlayerId: command.intoPlayerId }));
  }
};

export const playerLogic: Logic<PlayerState, PlayerCommand> = { initial, evolve, decide };
