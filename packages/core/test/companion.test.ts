import { describe, expect, it } from "vitest";
import { companionLink, feedIdentity, isFeedIdentity, ownerOfIdentity, parseCompanionLink } from "../src/companion.ts";

describe("companion links", () => {
  it("round-trips a site and a code", () => {
    const link = companionLink("https://clips.example.com", "a.b+c/d=");
    expect(link.startsWith("smashclips://feed?")).toBe(true);
    expect(parseCompanionLink(link)).toEqual({ site: "https://clips.example.com", code: "a.b+c/d=" });
  });

  it("keeps a port", () => {
    expect(parseCompanionLink(companionLink("http://localhost:5173", "x"))?.site).toBe("http://localhost:5173");
  });

  it.each([
    "https://clips.example.com/?code=x",
    "smashclips://other?site=https%3A%2F%2Fa.example&code=x",
    "smashclips://feed?site=https%3A%2F%2Fa.example",
    "smashclips://feed?code=x",
    "smashclips://feed?site=https%3A%2F%2Fa.example%2Fpath&code=x",
    "smashclips://feed?site=https%3A%2F%2Fuser%3Apw%40a.example&code=x",
    "smashclips://feed?site=file%3A%2F%2F%2Fetc&code=x",
    "not a link",
  ])("refuses %s", (link) => {
    expect(parseCompanionLink(link)).toBeUndefined();
  });
});

describe("feed identities", () => {
  it("reads the owner back", () => {
    const identity = feedIdentity("user-1", "k9");
    expect(isFeedIdentity(identity)).toBe(true);
    expect(ownerOfIdentity(identity)).toBe("user-1");
  });

  it("keeps a user id that contains a colon", () => {
    expect(ownerOfIdentity(feedIdentity("a:b", "k"))).toBe("a:b");
  });

  it("leaves a person's own identity alone", () => {
    expect(isFeedIdentity("user-1")).toBe(false);
    expect(ownerOfIdentity("user-1")).toBe("user-1");
  });
});
