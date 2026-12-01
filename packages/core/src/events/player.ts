/**
 * Events on a player's stream, written only by the Player entity.
 *
 * A user is a login; a player is someone who appears in games. Each user owns
 * one player. A guest who shows up in games gets a player with no user.
 */
import * as Schema from "effect/Schema";
import { Id } from "../ids.ts";
import { defineEvent } from "./define.ts";

export const PlayerRegistered = defineEvent("PlayerRegistered", {
  schema: Schema.Struct({
    playerId: Id,
    displayName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    userId: Schema.optionalKey(Schema.String),
  }),
});

/** An in-game name (a Switch nickname, a Factorio username) now maps to this player. */
export const OnlineNameLinked = defineEvent("OnlineNameLinked", {
  schema: Schema.Struct({
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    /** The game module the name belongs to. */
    moduleId: Schema.String,
  }),
});

/** This player turned out to be the same person as another, which now holds its history. */
export const PlayerMerged = defineEvent("PlayerMerged", {
  schema: Schema.Struct({ intoPlayerId: Id }),
});

export const playerEvents = [PlayerRegistered, OnlineNameLinked, PlayerMerged] as const;
