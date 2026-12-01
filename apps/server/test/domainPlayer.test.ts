import { newId } from "@smash-clips/core";
import { describe, expect, it } from "vitest";
import { draftToFact, toNewEvents, type Decision } from "../src/domain/decision.ts";
import { decide, evolve, initial, type PlayerCommand, type PlayerState } from "../src/domain/player.ts";

const playerId = newId();
const other = newId();
const register: PlayerCommand = { type: "register", playerId, displayName: "Ada" };
const link = (name: string, moduleId = "smash"): PlayerCommand => ({ type: "linkOnlineName", name, moduleId });
const merge = (intoPlayerId = other): PlayerCommand => ({ type: "merge", intoPlayerId });

/** The state after these commands, each of which must be accepted. */
const after = (...commands: ReadonlyArray<PlayerCommand>): PlayerState =>
  commands.reduce((state, command) => {
    const decision = decide(state, command);
    if (decision._tag !== "Accepted") throw new Error(`${command.type} was not accepted: ${JSON.stringify(decision)}`);
    return decision.events.map(draftToFact).reduce(evolve, state);
  }, initial);

const recorded = (decision: Decision) =>
  decision._tag === "Accepted" ? decision.events.map((event) => event.definition.type) : decision;

const rejected = expect.objectContaining({ _tag: "Rejected" });

describe("player: evolve", () => {
  it("follows a player from registered, through linked names, to merged", () => {
    let state = evolve(initial, { type: "PlayerRegistered", payload: { playerId, displayName: "Ada" } });
    expect(state).toMatchObject({ status: "active", playerId });
    state = evolve(state, { type: "OnlineNameLinked", payload: { name: "ADA", moduleId: "smash" } });
    expect(state.status === "active" && state.names.size).toBe(1);
    state = evolve(state, { type: "PlayerMerged", payload: { intoPlayerId: other } });
    expect(state).toEqual({ status: "merged", intoPlayerId: other });
    expect(evolve(state, { type: "OnlineNameLinked", payload: { name: "x", moduleId: "smash" } })).toBe(state);
  });

  it("ignores events on a stream with no registration", () => {
    expect(evolve(initial, { type: "OnlineNameLinked", payload: { name: "x", moduleId: "smash" } })).toEqual({ status: "absent" });
  });
});

describe("player: decide", () => {
  it("registers a player, with or without a user", () => {
    expect(decide(initial, register)).toMatchObject({ _tag: "Accepted", events: [{ payload: { playerId, displayName: "Ada" } }] });
    const owned = decide(initial, { ...register, userId: "user-1" });
    expect(owned).toMatchObject({ events: [{ payload: { userId: "user-1" } }] });
    const guest = decide(initial, register);
    expect(guest._tag === "Accepted" && "userId" in (guest.events[0]!.payload as object)).toBe(false);
  });

  it("rejects registering twice", () => {
    expect(decide(after(register), register)).toEqual(rejected);
  });

  it("answers NotFound for a player that was never registered", () => {
    expect(decide(initial, link("ADA"))).toEqual({ _tag: "NotFound" });
    expect(decide(initial, merge())).toEqual({ _tag: "NotFound" });
  });

  it("links a name once per module", () => {
    const state = after(register, link("ADA", "smash"));
    expect(recorded(decide(after(register), link("ADA")))).toEqual(["OnlineNameLinked"]);
    expect(recorded(decide(state, link("ADA", "smash")))).toEqual([]);
    // The same name in another game, and another name in the same game, are new.
    expect(recorded(decide(state, link("ADA", "factorio")))).toEqual(["OnlineNameLinked"]);
    expect(recorded(decide(state, link("ada", "smash")))).toEqual(["OnlineNameLinked"]);
  });

  it("does not confuse a name with a module id that share characters", () => {
    const state = after(register, link("b", "a"));
    expect(recorded(decide(state, link("", "ab")))).toEqual(["OnlineNameLinked"]);
  });

  it("merges into another player, never into itself", () => {
    expect(decide(after(register), merge(other))).toMatchObject({ _tag: "Accepted", events: [{ payload: { intoPlayerId: other } }] });
    expect(decide(after(register), merge(playerId))).toEqual(rejected);
  });

  it("rejects every command on a merged player", () => {
    const merged = after(register, merge());
    for (const command of [register, link("ADA"), merge(), merge(newId())]) {
      expect(decide(merged, command), command.type).toEqual(rejected);
    }
  });

  it("leaves names that break the schema to be refused as a reason", () => {
    const check = (state: PlayerState, command: PlayerCommand) => {
      const decision = decide(state, command);
      if (decision._tag !== "Accepted") throw new Error("expected the rules to accept; the schema is what refuses");
      return toNewEvents(decision.events, { cause: { _tag: "System" } });
    };
    expect(check(initial, { ...register, displayName: "" })).toMatchObject({ ok: false });
    expect(check(initial, { ...register, displayName: "x".repeat(65) })).toMatchObject({ ok: false });
    expect(check(after(register), link("x".repeat(65)))).toMatchObject({ ok: false, reason: expect.stringContaining("OnlineNameLinked") });
    expect(check(after(register), link("ADA"))).toMatchObject({ ok: true });
  });
});
