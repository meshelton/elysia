import { MatchCorrected, MatchEnded, MatchStarted, newId, type KnownPlayer } from "@smash-clips/core";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  SmashMatch,
  correctionFields,
  creditKos,
  fold,
  gameObservations,
  koHighlights,
  matchView,
  modeOfPorts,
  observe,
  peopleOf,
  placesFromKos,
  smashHighlights,
  unknownNames,
  type SmashCorrection,
} from "../src/index.ts";
import { duel, everyone, mk, p, people, pprct, shelly, szunami, world } from "./support.ts";

const fix = (w: ReturnType<typeof world>, correction: SmashCorrection, index = 0) => {
  const match = w.views()[index] ?? w.matchIds().map((id) => matchView(w.state(id), people)).find((view) => view?.deleted)!;
  const fields = correctionFields(correction, match);
  if (!fields.ok) throw new Error(fields.reason);
  w.record(match.id, { definition: MatchCorrected, payload: { correctedByUserId: "user-1", fields: fields.fields as never } });
};

describe("places from the stocks lost", () => {
  it("the one left standing is first, the others in the reverse of the order they went out", () => {
    const ports = [1, 2, 3].map((port) => ({ port, stocks: 1 }));
    expect(placesFromKos(ports, [{ at: 10, port: 3 }, { at: 20, port: 1 }])).toEqual({ 1: 2, 2: 1, 3: 3 });
  });

  it("cannot say when two are still standing, when nobody is, or when a stock count was never read", () => {
    const ports = [1, 2, 3].map((port) => ({ port, stocks: 1 }));
    expect(placesFromKos(ports, [{ at: 10, port: 3 }])).toBeUndefined();
    expect(placesFromKos(ports, [{ at: 10, port: 3 }, { at: 11, port: 2 }, { at: 12, port: 1 }])).toBeUndefined();
    expect(placesFromKos([{ port: 1, stocks: 1 }, { port: 2 }], [{ at: 10, port: 1 }])).toBeUndefined();
  });

  it("team mates share a place", () => {
    const ports = [{ port: 1, stocks: 1, team: "red" }, { port: 2, stocks: 1, team: "blue" }, { port: 3, stocks: 1, team: "red" }, { port: 4, stocks: 1, team: "blue" }];
    expect(placesFromKos(ports, [{ at: 10, port: 1 }, { at: 20, port: 2 }, { at: 30, port: 4 }])).toEqual({ 1: 1, 2: 2, 3: 1, 4: 2 });
  });

  it("mode needs two meters at least", () => {
    expect(modeOfPorts([])).toBeUndefined();
    expect(modeOfPorts([{}])).toBeUndefined();
    expect(modeOfPorts([{}, {}, {}, {}, {}])).toBe("ffa");
  });

  it("a credit that names its victim only goes to that victim", () => {
    const kos = [{ at: 10, port: 1 }, { at: 10.5, port: 2 }];
    expect(creditKos(kos, [{ at: 10.6, byPort: 3, victimPort: 1 }], [1, 2, 3]).map((ko) => ko.byPort)).toEqual([3, undefined]);
    expect(creditKos(kos, [{ at: 30, byPort: 3 }], [1, 2, 3]).map((ko) => ko.byPort)).toEqual([undefined, undefined]);
  });
});

describe("the view of a match", () => {
  it("fits the schema the API sends, for every shape a night produces", () => {
    const w = world();
    w.observe(gameObservations(duel(100)));
    w.observe([observe("go", 400, {})]);
    w.observe(gameObservations(duel(700, { results: false, players: [p(1, "who dis", "Roy"), p(2, "szunami", "Fox")] })));
    for (const view of w.views()) expect(() => Schema.encodeSync(SmashMatch)(view)).not.toThrow();
    expect(w.views()).toHaveLength(3);
  });

  it("is nothing for a stream no run has started, and names the run of a match started by hand as none", () => {
    expect(matchView(fold([]))).toBeUndefined();
    const matchId = newId();
    const byHand = fold([
      { type: MatchStarted.type, payload: { matchId, sessionId: newId(), startedAt: 5 } },
      { type: MatchEnded.type, payload: { endedAt: 65 } },
    ]);
    expect(matchView(byHand)).toMatchObject({ id: matchId, startedAt: 5, endedAt: 65, players: [], kos: [] });
    expect(matchView(byHand)).not.toHaveProperty("runId");
  });

  it("names a player from the nicknames known today, not from what was known when the game was read", () => {
    const w = world();
    w.observe(gameObservations(duel(100, { players: [p(1, "shelly", "Roy"), p(2, "newkid", "Fox")] })));
    const state = w.state(w.matchIds()[0]!);
    expect(matchView(state, people)!.players[1]).not.toHaveProperty("playerId");
    // The "who is this?" was answered afterwards.
    const kid: KnownPlayer = { id: newId(), displayName: "Kid", onlineNames: [{ name: "NewKid", moduleId: "smash" }] };
    expect(matchView(state, peopleOf([...everyone, kid]))!.players[1]).toMatchObject({ playerId: kid.id, displayName: "Kid" });
    // A nickname of another game is not a Smash nickname.
    const other: KnownPlayer = { ...kid, onlineNames: [{ name: "newkid", moduleId: "factorio" }] };
    expect(matchView(state, peopleOf([...everyone, other]))!.players[1]).not.toHaveProperty("playerId");
  });

  it("follows a player who was merged into another", () => {
    const w = world();
    w.observe(gameObservations(duel(100)));
    const state = w.state(w.matchIds()[0]!);
    const merged = everyone.map((player) =>
      player.id === szunami.id ? { ...player, mergedInto: mk.id } : player.id === mk.id ? { ...player, onlineNames: [...mk.onlineNames, ...szunami.onlineNames] } : player,
    );
    expect(matchView(state, peopleOf(merged))!.players[1]).toMatchObject({ playerId: mk.id, displayName: "Mika" });
    // Even when the nickname itself is no longer linked to anyone, the player it was read as is followed.
    const unlinked = everyone.map((player) => (player.id === szunami.id ? { ...player, onlineNames: [], mergedInto: mk.id } : player));
    expect(matchView(state, peopleOf(unlinked))!.players[1]).toMatchObject({ playerId: mk.id });
  });
});

describe("fix this match", () => {
  it("changes players, characters, the stage, the mode, the times and the result, and a later fix wins", () => {
    const w = world();
    w.observe(gameObservations(duel(100)));
    fix(w, { players: [{ port: 2, playerId: pprct.id, character: "Mii Gunner" }], stage: "Final Destination", startedAt: 98, endedAt: 190 });
    expect(w.views()[0]).toMatchObject({ startedAt: 98, endedAt: 190, stage: "final-destination", corrected: true });
    expect(w.views()[0]!.players[1]).toMatchObject({ playerId: pprct.id, displayName: "Pat", character: "mii-gunner", name: "szunami" });
    fix(w, { places: [{ port: 1, place: 2 }, { port: 2, place: 1 }] });
    expect(w.views()[0]!.players.map((player) => player.place)).toEqual([2, 1]);
    fix(w, { places: null });
    expect(w.views()[0]!.players.map((player) => player.place)).toEqual([undefined, undefined]);
    fix(w, { players: [{ port: 2, playerId: null }] });
    expect(w.views()[0]!.players[1]).toMatchObject({ guest: true, name: "szunami" });
    expect(w.views()[0]!.players[1]).not.toHaveProperty("playerId");
  });

  it("adds a player the detector never read and removes one it read by mistake", () => {
    const w = world();
    w.observe(gameObservations(duel(100, { results: false })));
    fix(w, { players: [{ port: 3, playerId: mk.id, character: "Kirby" }], mode: "ffa" });
    expect(w.views()[0]!.players.map((player) => [player.port, player.playerId])).toEqual([[1, shelly.id], [2, szunami.id], [3, mk.id]]);
    expect(w.views()[0]!.mode).toBe("ffa");
    fix(w, { players: [{ port: 3, removed: true }], mode: "1v1" });
    expect(w.views()[0]!.players.map((player) => player.port)).toEqual([1, 2]);
  });

  it("deletes a false match and puts it back", () => {
    const w = world();
    w.observe(gameObservations(duel(100)));
    fix(w, { deleted: true });
    const [view] = w.matchIds().map((id) => matchView(w.state(id), people));
    expect(view).toMatchObject({ deleted: true });
    fix(w, { deleted: false });
    expect(w.views()[0]).toMatchObject({ deleted: false });
  });

  it("refuses a correction that makes no sense", () => {
    const w = world();
    w.observe(gameObservations(duel(100)));
    const [match] = w.views();
    const reason = (correction: SmashCorrection) => {
      const result = correctionFields(correction, match!);
      return result.ok ? undefined : result.reason;
    };
    expect(reason({})).toMatch(/changes nothing/);
    expect(reason({ endedAt: 90 })).toMatch(/end after it starts/);
    expect(reason({ startedAt: 500 })).toMatch(/end after it starts/);
    expect(reason({ places: [{ port: 1, place: 1 }] })).toMatch(/every player/);
    expect(reason({ places: [{ port: 1, place: 2 }, { port: 2, place: 2 }] })).toMatch(/first/);
    expect(reason({ places: [{ port: 1, place: 1 }, { port: 5, place: 2 }] })).toMatch(/port 5 is not in this match/);
    expect(reason({ players: [{ port: 1 }, { port: 1 }] })).toMatch(/twice/);
    expect(reason({ stage: "???" })).toMatch(/stage/);
    expect(reason({ players: [{ port: 3, playerId: mk.id }], places: [{ port: 1, place: 1 }, { port: 2, place: 2 }, { port: 3, place: 3 }] })).toBeUndefined();
  });
});

describe("who is this?", () => {
  it("lists nicknames nobody owns, most seen first, and leaves out guests and deleted matches", () => {
    const w = world();
    w.observe(gameObservations(duel(100, { players: [p(1, "shelly", "Roy"), p(2, "NewKid", "Fox")] })));
    w.observe(gameObservations(duel(400, { players: [p(1, "newkid", "Roy"), p(2, "other", "Fox")] })));
    w.observe(gameObservations(duel(700, { players: [p(1, "newkid", "Roy"), p(2, "ghost", "Fox")] })));
    expect(unknownNames(w.views())).toEqual([
      { name: "newkid", games: 3, lastSessionId: w.sessionId },
      { name: "ghost", games: 1, lastSessionId: w.sessionId },
      { name: "other", games: 1, lastSessionId: w.sessionId },
    ]);
    fix(w, { players: [{ port: 2, playerId: null }] }, 1);
    fix(w, { deleted: true }, 2);
    const all = w.matchIds().map((id) => matchView(w.state(id), people)!);
    expect(unknownNames(all).map((each) => [each.name, each.games])).toEqual([["newkid", 2]]);
  });
});

describe("highlights", () => {
  const camera = (ownerUserId: string) => ({ trackId: newId(), kind: "camera" as const, label: ownerUserId, ownerUserId, offset: 0, original: "x", hasAudio: false });

  it("every KO is one, labelled with who got whom, with the cameras of the two players", () => {
    const w = world();
    w.observe(gameObservations(duel(100)));
    const cams = [camera(shelly.userId!), camera(szunami.userId!), camera(mk.userId!)];
    const game = { trackId: newId(), kind: "game" as const, label: "Game", offset: 0, original: "g", hasAudio: true };
    const highlights = koHighlights(w.views(), { tracks: [game, ...cams], players: everyone });
    expect(highlights.map((each) => [each.at, each.label])).toEqual([
      [130, "Shelly (Roy) KO'd Sam (Mii Brawler)"],
      [161, "Sam (Mii Brawler) KO'd Shelly (Roy)"],
      [194.5, "Shelly (Roy) KO'd Sam (Mii Brawler)"],
    ]);
    expect(highlights[0]!.trackIds).toEqual([cams[0]!.trackId, cams[1]!.trackId]);
  });

  it("says a stock was lost when nobody was seen taking it, and uses the nickname of a stranger", () => {
    const w = world();
    w.observe(
      gameObservations({ start: 100, end: 300, results: false, players: [p(1, "shelly", "Roy"), p(2, "rando", "Fox"), p(3, "mk", "Kirby")], kos: [{ at: 150, port: 2 }] }),
    );
    expect(koHighlights(w.views()).map((each) => each.label)).toEqual(["rando (Fox) lost a stock"]);
    expect(koHighlights(w.views())[0]!.trackIds).toEqual([]);
  });

  it("the module's hook works from the events of a session's matches, and skips deleted ones and replaced runs", () => {
    const w = world();
    w.observe(gameObservations(duel(100)));
    w.observe(gameObservations(duel(400)));
    const stored = () =>
      w.events().filter((event) => event.stream !== "detection").map((event, index) => ({
        globalSeq: index + 1,
        streamId: `match/${event.stream}`,
        version: index + 1,
        type: event.type,
        payload: event.payload,
        meta: { schemaVersion: 1, cause: { _tag: "System" as const } },
        at: "2026-12-01T00:00:00.000Z",
      }));
    expect(smashHighlights(stored() as never, { tracks: [], players: everyone })).toHaveLength(6);
    fix(w, { deleted: true }, 1);
    expect(smashHighlights(stored() as never, { tracks: [], players: everyone }).map((each) => each.at)).toEqual([130, 161, 194.5]);
    // An offline run that finds only the second game replaces the live one.
    w.observe(gameObservations(duel(400)), "offline");
    w.supersede("offline");
    expect(smashHighlights(stored() as never)).toEqual([]);
  });
});
