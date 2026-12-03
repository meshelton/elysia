import { describe, expect, it } from "vitest";
import { parseDiscordNote } from "../src/settings.ts";

describe("the Discord note", () => {
  it("reads client_id and client_secret lines, whatever the spacing and line ends", () => {
    expect(parseDiscordNote("client_id=123\r\nclient_secret = abc\n")).toEqual({ clientId: "123", clientSecret: "abc" });
  });

  it("says which is missing and never prints a value", () => {
    expect(() => parseDiscordNote("client_id=123")).toThrow("the Discord note has no client_secret");
    expect(() => parseDiscordNote("client_secret=very-secret")).toThrow(/^the Discord note has no client_id$/);
  });
});
