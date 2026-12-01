import { NotFound, Unauthorized } from "effect/http-api/HttpApiError";
import { describe, expect, it } from "vitest";
import { clipView, isClipId, isNotFound, shouldPoll, titleFor } from "../src/features/share/clipView.ts";

describe("clipView", () => {
  it("maps each clip status to what the page shows", () => {
    expect(clipView({ status: "ready", title: "T", url: "https://x/y.mp4" })).toEqual({
      kind: "ready",
      title: "T",
      url: "https://x/y.mp4",
      // Without a separate download link, the play link is the fallback.
      downloadUrl: "https://x/y.mp4",
    });
    expect(clipView({ status: "ready", title: "T", url: "https://x/y.mp4", downloadUrl: "https://x/dl" })).toMatchObject({
      downloadUrl: "https://x/dl",
    });
    expect(clipView({ status: "rendering", title: "T" })).toEqual({ kind: "rendering", title: "T" });
    expect(clipView({ status: "failed", title: "T" })).toEqual({ kind: "failed", title: "T" });
  });

  it("does not offer a player for a ready clip without a link", () => {
    expect(clipView({ status: "ready", title: "T" }).kind).toBe("unreachable");
  });

  it("polls only while rendering", () => {
    expect(shouldPoll({ kind: "rendering", title: "T" })).toBe(true);
    for (const kind of ["loading", "notFound", "unreachable"] as const) expect(shouldPoll({ kind })).toBe(false);
    expect(shouldPoll({ kind: "failed", title: "T" })).toBe(false);
    expect(shouldPoll({ kind: "ready", title: "T", url: "u", downloadUrl: "u" })).toBe(false);
  });

  it("names the tab after the clip, and not at all when there is no clip", () => {
    expect(titleFor({ kind: "rendering", title: "T" })).toBe("T");
    expect(titleFor({ kind: "notFound" })).toBeUndefined();
    expect(titleFor({ kind: "loading" })).toBeUndefined();
  });
});

describe("recognising answers", () => {
  it("accepts only UUIDs as clip ids", () => {
    expect(isClipId("00000000-0000-4000-8000-000000000001")).toBe(true);
    expect(isClipId("abc")).toBe(false);
    expect(isClipId("")).toBe(false);
  });

  it("tells not-found from other failures", () => {
    expect(isNotFound(new NotFound({}))).toBe(true);
    expect(isNotFound(new Unauthorized({}))).toBe(false);
    expect(isNotFound(new Error("Failed to fetch"))).toBe(false);
    expect(isNotFound(undefined)).toBe(false);
  });
});
