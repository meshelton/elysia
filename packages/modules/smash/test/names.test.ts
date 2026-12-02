import { newId } from "@smash-clips/core";
import { describe, expect, it } from "vitest";
import { allowedEdits, editDistance, fighterName, matchName, slug, stageName, tidyName } from "../src/index.ts";

const shelly = newId();
const szunami = newId();
const pprct = newId();
const known = [
  { name: "shelly", playerId: shelly },
  { name: "Shells", playerId: shelly },
  { name: "szunami", playerId: szunami },
  { name: "pprct.", playerId: pprct },
];

describe("matching a nickname read off the screen", () => {
  it("is exact when only case and spacing differ", () => {
    expect(matchName("  SHELLY ", known)).toEqual({ playerId: shelly, nameMatch: "exact" });
    expect(matchName("pprct.", known)).toEqual({ playerId: pprct, nameMatch: "exact" });
  });

  it("picks the closest known name when the reader slipped", () => {
    expect(matchName("she11y", known)).toEqual({ playerId: shelly, nameMatch: "fuzzy" });
    expect(matchName("szunarni", known)).toEqual({ playerId: szunami, nameMatch: "fuzzy" });
    expect(matchName("pprct", known)).toEqual({ playerId: pprct, nameMatch: "fuzzy" });
    // Two of one player's nicknames being equally close is no reason to doubt.
    expect(matchName("shelys", known)?.playerId).toBe(shelly);
  });

  it("leaves a stranger, an empty name, and a toss-up between two people unmatched", () => {
    expect(matchName("xX_rando_Xx", known)).toBeUndefined();
    expect(matchName("   ", known)).toBeUndefined();
    expect(matchName("shelly", [])).toBeUndefined();
    const twins = [{ name: "marta", playerId: shelly }, { name: "marte", playerId: szunami }];
    expect(matchName("mart3", twins)).toBeUndefined();
    expect(matchName("marta", twins)).toEqual({ playerId: shelly, nameMatch: "exact" });
  });

  it("allows no slips in a very short name, and one per four characters after that", () => {
    expect([1, 3, 4, 7, 8, 12].map(allowedEdits)).toEqual([0, 0, 1, 1, 2, 3]);
    expect(matchName("mj", [{ name: "mk", playerId: shelly }])).toBeUndefined();
    expect(editDistance("kitten", "sitting")).toBe(3);
  });

  it("tidies names, and makes ids of characters and stages", () => {
    expect(tidyName("  ｓｈｅｌｌｙ   jr ")).toBe("shelly jr");
    expect(slug("Pokémon Stadium 2")).toBe("pokemon-stadium-2");
    expect(slug("Mr. Game & Watch")).toBe("mr-game-watch");
    expect(slug("!!!")).toBe("");
    expect(fighterName("mii-brawler")).toBe("Mii Brawler");
    expect(fighterName("banjo-kazooie")).toBe("Banjo & Kazooie");
    expect(fighterName("some-new-fighter")).toBe("Some New Fighter");
    expect(stageName("pokemon-stadium-2")).toBe("Pokémon Stadium 2");
  });
});
