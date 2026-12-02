import { describe, expect, it } from "vitest";
import {
  AS_READ,
  GUEST,
  correctionOf,
  emptyRow,
  formOf,
  gameSummary,
  koLine,
  koPosition,
  nextPort,
  ordinalWord,
  parseTime,
  placementsText,
  ratingText,
  recordText,
  resultLine,
  sparkline,
  stocksText,
  winRate,
  type FixForm,
} from "../src/features/smash/format.ts";
import { duel, freeForAll, pprct, szunami } from "../src/features/smash/testing/fixtures.ts";

describe("wording", () => {
  it("places, records and rates", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22].map(ordinalWord)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd"]);
    expect(recordText({ wins: 3, losses: 1 })).toBe("3–1");
    expect(placementsText([2, 0, 1])).toBe("1st ×2, 3rd ×1");
    expect(placementsText([])).toBe("—");
    expect(ratingText({ ordinal: 3.14159 })).toBe("3.1");
    expect(winRate(5, 8)).toBe("63%");
    expect(winRate(0, 0)).toBe("—");
  });

  it("a game in one line, and who won it", () => {
    expect(gameSummary(duel)).toBe("1v1 · Battlefield · starts 1:40 · 1:35 long");
    expect(gameSummary({ ...freeForAll, mode: undefined, stage: undefined, endedAt: undefined })).toBe("Mode unknown · starts 7:13 · in progress");
    expect(resultLine(duel)).toBe("Shelly won.");
    expect(resultLine(freeForAll)).toBe("No winner recorded.");
    expect(resultLine({ ...duel, endedAt: undefined })).toBe("Still being played.");
    expect(resultLine({ ...duel, players: [] })).toBe("No players were read for this game.");
    const team = { ...duel, players: duel.players.map((player) => ({ ...player, place: 1 })) };
    expect(resultLine(team)).toBe("Shelly and Szunami won.");
  });

  it("stocks and KOs", () => {
    expect(duel.players.map(stocksText)).toEqual(["1 of 2 stocks left", "0 of 2 stocks left"]);
    expect(stocksText({ port: 1 })).toBe("—");
    expect(koLine(duel, duel.kos[0]!)).toBe("2:10 Shelly KO'd Szunami (at 132%)");
    expect(koLine(freeForAll, { at: 500, port: 3, inferred: true })).toBe("8:20 pprct. lost a stock (worked out from the stock count)");
    expect(koLine(duel, { at: 150, port: 1, byPort: 2, credit: "assumed" })).toBe("2:30 Szunami KO'd Shelly (or a self-destruct)");
    expect(koLine(duel, { at: 150, port: 7 })).toBe("2:30 Player 7 lost a stock");
    expect(koPosition(duel, 147.5)).toBe(50);
    expect(koPosition(duel, 900)).toBe(100);
  });

  it("a rating's history as a line", () => {
    expect(sparkline([1], 96, 24)).toBe("");
    expect(sparkline([0, 10, 5], 96, 24)).toBe("0.0,24.0 48.0,0.0 96.0,12.0");
    expect(sparkline([3, 3], 96, 24)).toBe("0.0,24.0 96.0,24.0");
  });

  it("reads a time as typed", () => {
    expect(parseTime("83.4")).toBe(83.4);
    expect(parseTime(" 1:23.4 ")).toBeCloseTo(83.4);
    expect(parseTime("1:02:03")).toBe(3723);
    expect(parseTime("soon")).toBeUndefined();
    expect(parseTime("")).toBeUndefined();
    expect(parseTime("1:2:3:4")).toBeUndefined();
  });
});

describe("the fix form", () => {
  const form = (change: (form: FixForm) => FixForm) => correctionOf(change(formOf(duel)), duel);
  const row = (port: number, change: object) => (now: FixForm) => ({
    ...now,
    players: now.players.map((each) => (each.port === port ? { ...each, ...change } : each)),
  });

  it("opens with the match as it is shown, and sends nothing when nothing was changed", () => {
    expect(formOf(duel)).toEqual({
      mode: "1v1",
      stage: "Battlefield",
      startedAt: "1:40.00",
      endedAt: "3:15.00",
      players: [
        { port: 1, who: duel.players[0]!.playerId, character: "Roy", place: "1", team: "", removed: false },
        { port: 2, who: duel.players[1]!.playerId, character: "Mii Brawler", place: "2", team: "", removed: false },
      ],
    });
    expect(form((now) => now)).toEqual({ ok: false, reason: "Nothing was changed." });
    // The same thing typed differently is not a change.
    expect(form((now) => ({ ...now, stage: "battlefield " }))).toEqual({ ok: false, reason: "Nothing was changed." });
  });

  it("sends only what was changed", () => {
    expect(form((now) => ({ ...now, stage: "Smashville", startedAt: "1:38.5" }))).toEqual({
      ok: true,
      correction: { stage: "Smashville", startedAt: 98.5 },
    });
    expect(form(row(2, { who: pprct.id, character: "Mii Gunner" }))).toEqual({
      ok: true,
      correction: { players: [{ port: 2, playerId: pprct.id, character: "Mii Gunner" }] },
    });
    expect(form(row(2, { who: GUEST }))).toEqual({ ok: true, correction: { players: [{ port: 2, playerId: null }] } });
    expect(form((now) => row(1, { place: "2" })(row(2, { place: "1" })(now)))).toEqual({
      ok: true,
      correction: { places: [{ port: 1, place: 2 }, { port: 2, place: 1 }] },
    });
    expect(form((now) => row(1, { place: "" })(row(2, { place: "" })(now)))).toEqual({ ok: true, correction: { places: null } });
  });

  it("adds a player the detector missed and removes one it made up", () => {
    const free = nextPort(formOf(duel));
    expect(free).toBe(3);
    const added = form((now) => ({
      ...now,
      mode: "ffa",
      players: [...now.players.map((each) => ({ ...each, place: each.port === 1 ? "1" : "2" })), { ...emptyRow(3), who: szunami.id, character: "Kirby", place: "3" }],
    }));
    expect(added).toEqual({
      ok: true,
      correction: {
        mode: "ffa",
        players: [{ port: 3, playerId: szunami.id, character: "Kirby" }],
        places: [{ port: 1, place: 1 }, { port: 2, place: 2 }, { port: 3, place: 3 }],
      },
    });
    // The places are then among those who are left.
    expect(form(row(2, { removed: true }))).toEqual({
      ok: true,
      correction: { players: [{ port: 2, removed: true }], places: [{ port: 1, place: 1 }] },
    });
    // A row added and removed again was never there.
    expect(form((now) => ({ ...now, players: [...now.players, { ...emptyRow(3), removed: true }] }))).toEqual({ ok: false, reason: "Nothing was changed." });
    expect(nextPort({ ...formOf(duel), players: [1, 2, 3, 4, 5, 6, 7, 8].map(emptyRow) })).toBeUndefined();
  });

  it("says what is wrong instead of sending a correction that cannot be", () => {
    expect(form((now) => ({ ...now, endedAt: "1:00" }))).toEqual({ ok: false, reason: "The game has to end after it starts." });
    expect(form((now) => ({ ...now, startedAt: "later" }))).toMatchObject({ ok: false, reason: expect.stringContaining("minutes:seconds") });
    expect(form(row(2, { place: "" }))).toEqual({ ok: false, reason: "Give every player a place, or none of them." });
    expect(form(row(1, { place: "2" }))).toEqual({ ok: false, reason: "Somebody has to be 1st." });
    expect(form((now) => ({ ...now, stage: "" }))).toMatchObject({ ok: false });
    expect(form(row(1, { character: "  " }))).toMatchObject({ ok: false });
    expect(form(row(1, { who: AS_READ }))).toMatchObject({ ok: false, reason: expect.stringContaining("cannot be un-set") });
    expect(form((now) => ({ ...now, mode: "" }))).toEqual({ ok: false, reason: "Pick a mode." });
  });

  it("an unknown nickname opens as “whoever the nickname belongs to” and can be named or made a guest", () => {
    expect(formOf(freeForAll).players[2]).toMatchObject({ port: 3, who: AS_READ, place: "" });
    const named = correctionOf(
      { ...formOf(freeForAll), players: formOf(freeForAll).players.map((each) => (each.port === 3 ? { ...each, who: pprct.id } : each)) },
      freeForAll,
    );
    expect(named).toEqual({ ok: true, correction: { players: [{ port: 3, playerId: pprct.id }] } });
  });
});
