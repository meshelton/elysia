import { ClipRenamed } from "@smash-clips/core";
import { describe, expect, it } from "vitest";
import { toNewEvents, unstorableText } from "../src/domain/decision.ts";

describe("text the database cannot store", () => {
  it("is named as the problem it is", () => {
    expect(unstorableText({ title: "plain é 日本 😀" })).toBeUndefined();
    expect(unstorableText({ title: "a\u0000b" })).toMatch(/NUL/);
    expect(unstorableText({ nested: [{ label: "half \ud83d" }] })).toMatch(/surrogate/);
    expect(unstorableText({ label: "\ude00 half" })).toMatch(/surrogate/);
    // A backslash followed by "u0000" typed as text is not a NUL.
    expect(unstorableText({ title: "\\u0000" })).toBeUndefined();
  });

  it("makes a command with such text a rejection, not a store failure", () => {
    const result = toNewEvents([{ definition: ClipRenamed, payload: { title: "a\u0000b" } }], { cause: { _tag: "System" } });
    expect(result).toMatchObject({ ok: false });
    expect(result.ok === false && result.reason).toMatch(/ClipRenamed is not valid: text may not contain the NUL character/);
  });
});
