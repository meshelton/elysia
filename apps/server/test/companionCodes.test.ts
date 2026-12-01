/**
 * The codes and feed tokens the desktop companion carries, as plain
 * functions: what is signed can be read back, and nothing else can.
 */
import { COMPANION_CODE_SECONDS } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
  bearerToken,
  FEED_TOKEN_SECONDS,
  feedState,
  readCode,
  readFeedToken,
  signCode,
  signFeedToken,
  UsedCodes,
  type CodeClaims,
  type FeedClaims,
} from "../src/companion/codes.ts";
import { makeCompanion } from "../src/services/Companion.ts";

const SECRET = "a-test-secret-for-companion-links-123456";
const NOW = Date.parse("2026-12-01T20:00:00.000Z");

const code: CodeClaims = {
  userId: "u-sam",
  userName: "Sam",
  label: "Factorio: Space Age",
  room: "5e0f61b4-8215-4210-a913-d08016474dda",
  nonce: "a1b2c3d4e5f6",
};
const feed: FeedClaims = { ingressId: "IN_abc", room: code.room, userId: "u-sam" };

/** The same token with its claims replaced and its signature kept. */
const withClaims = (token: string, change: (claims: Record<string, unknown>) => Record<string, unknown>) => {
  const [body, signature] = token.split(".") as [string, string];
  const claims = JSON.parse(Buffer.from(body, "base64url").toString());
  return `${Buffer.from(JSON.stringify(change(claims))).toString("base64url")}.${signature}`;
};

describe("a code", () => {
  const signed = signCode(SECRET, code, NOW, COMPANION_CODE_SECONDS);

  it("reads back what was signed, and when it runs out", () => {
    expect(readCode(SECRET, signed, NOW)).toEqual({ ...code, expiresAtMs: NOW + COMPANION_CODE_SECONDS * 1000 });
  });

  it("fits in a link: letters, digits, dots, dashes and underscores only", () => {
    expect(signed).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });

  it("works until it runs out, and not a moment after", () => {
    expect(readCode(SECRET, signed, NOW + COMPANION_CODE_SECONDS * 1000 - 1)).toBeDefined();
    expect(readCode(SECRET, signed, NOW + COMPANION_CODE_SECONDS * 1000)).toBeUndefined();
  });

  it("is refused when anything in it was changed", () => {
    expect(readCode(SECRET, withClaims(signed, (claims) => ({ ...claims, userId: "u-admin" })), NOW)).toBeUndefined();
    expect(readCode(SECRET, withClaims(signed, (claims) => ({ ...claims, exp: 9_999_999_999 })), NOW)).toBeUndefined();
    expect(readCode(SECRET, `${signed}x`, NOW)).toBeUndefined();
    expect(readCode(SECRET, signed.slice(0, -2), NOW)).toBeUndefined();
  });

  it("is refused when signed with another secret", () => {
    expect(readCode("another-secret-another-secret-another", signed, NOW)).toBeUndefined();
  });

  it("is refused when it is not a code at all", () => {
    for (const junk of ["", ".", "abc", "abc.def", "a.b.c", "é.é"]) expect(readCode(SECRET, junk, NOW)).toBeUndefined();
  });
});

describe("a feed token", () => {
  const signed = signFeedToken(SECRET, feed, NOW);

  it("reads back what was signed, for a day", () => {
    expect(readFeedToken(SECRET, signed, NOW)).toEqual(feed);
    expect(readFeedToken(SECRET, signed, NOW + FEED_TOKEN_SECONDS * 1000 - 1)).toEqual(feed);
    expect(readFeedToken(SECRET, signed, NOW + FEED_TOKEN_SECONDS * 1000)).toBeUndefined();
  });

  it("is refused when changed", () => {
    expect(readFeedToken(SECRET, withClaims(signed, (claims) => ({ ...claims, ingressId: "IN_other" })), NOW)).toBeUndefined();
  });

  it("cannot pass as a code, nor a code as a feed token", () => {
    expect(readCode(SECRET, signed, NOW)).toBeUndefined();
    expect(readFeedToken(SECRET, signCode(SECRET, code, NOW, COMPANION_CODE_SECONDS), NOW)).toBeUndefined();
    // Not even one that carries every field of both.
    const both = signFeedToken(SECRET, { ...feed, ...code } as FeedClaims, NOW);
    expect(readCode(SECRET, both, NOW)).toBeUndefined();
  });
});

describe("the bearer token of a request", () => {
  it("is what follows `Bearer`, in any case", () => {
    expect(bearerToken("Bearer abc.def")).toBe("abc.def");
    expect(bearerToken("bearer abc.def")).toBe("abc.def");
  });

  it("is missing from anything else", () => {
    for (const header of [undefined, "", "Bearer", "Bearer ", "Basic abc", "abc.def", "Bearer a b"]) {
      expect(bearerToken(header)).toBeUndefined();
    }
  });
});

describe("used codes", () => {
  it("lets a code be used once", () => {
    const used = new UsedCodes();
    expect(used.use("n1", NOW + 1000, NOW)).toBe(true);
    expect(used.use("n1", NOW + 1000, NOW)).toBe(false);
    expect(used.use("n2", NOW + 1000, NOW)).toBe(true);
  });

  it("lets a code that was handed back be used again", () => {
    const used = new UsedCodes();
    used.use("n1", NOW + 1000, NOW);
    used.release("n1");
    expect(used.use("n1", NOW + 1000, NOW)).toBe(true);
  });

  it("forgets a code once it has run out, when it could no longer be read anyway", () => {
    const used = new UsedCodes();
    used.use("n1", NOW + 1000, NOW);
    used.use("n2", NOW + 5000, NOW);
    used.use("n3", NOW + 9000, NOW + 2000);
    expect((used as unknown as { used: Map<string, number> }).used.has("n1")).toBe(false);
    expect(used.use("n2", NOW + 5000, NOW + 2000)).toBe(false);
  });
});

describe("the Companion service", () => {
  const companion = makeCompanion({ secret: SECRET, baseUrl: "https://clips.example.com/some/path" });
  const run = Effect.runPromise;

  it("knows the site by its origin alone", () => {
    expect(companion.site).toBe("https://clips.example.com");
  });

  it("trades a code in once, and again after it was handed back", async () => {
    const issued = await run(companion.issueCode(code));
    expect(issued.expiresInSeconds).toBe(COMPANION_CODE_SECONDS);
    expect(await run(companion.redeemCode(issued.code))).toEqual(code);
    expect(await run(companion.redeemCode(issued.code))).toBeUndefined();
    await run(companion.releaseCode(code));
    expect(await run(companion.redeemCode(issued.code))).toEqual(code);
  });

  it("issues feed tokens it can read back, and reads nothing from junk", async () => {
    expect(await run(companion.readFeedToken(await run(companion.issueFeedToken(feed))))).toEqual(feed);
    expect(await run(companion.readFeedToken("junk"))).toBeUndefined();
    expect(await run(companion.redeemCode("junk"))).toBeUndefined();
  });
});

describe("whether a feed's night is still on", () => {
  it("follows the session once there is one, whatever the room", () => {
    expect(feedState({ sessionStatus: "recording", roomOpen: false })).toBe("live");
    expect(feedState({ sessionStatus: "assembling", roomOpen: true })).toBe("ended");
    expect(feedState({ sessionStatus: "ready", roomOpen: true })).toBe("ended");
  });

  it("follows the room while nobody has published", () => {
    expect(feedState({ sessionStatus: undefined, roomOpen: true })).toBe("live");
    expect(feedState({ sessionStatus: undefined, roomOpen: false })).toBe("ended");
  });
});
