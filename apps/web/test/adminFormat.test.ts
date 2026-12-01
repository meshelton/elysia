import { timestamp } from "@smash-clips/core";
import { BadRequest, Forbidden, NotFound } from "effect/http-api/HttpApiError";
import { describe, expect, it } from "vitest";
import {
  absoluteUrl,
  checkTitle,
  errorReason,
  formatBytes,
  inviteState,
  plural,
} from "../src/features/admin/format.ts";
import {
  countClips,
  removeClipFrom,
  removeSessionFrom,
  renameClipIn,
  renameSessionIn,
  sessionDeleteWarning,
} from "../src/features/admin/overview.ts";
import { overview, sessionA, sessionB } from "../src/features/admin/testing/fixtures.ts";

describe("formatBytes", () => {
  it("picks the unit a person would", () => {
    expect(formatBytes(0)).toBe("0 KB");
    expect(formatBytes(1)).toBe("1 KB");
    expect(formatBytes(1_499)).toBe("1 KB");
    expect(formatBytes(45_600)).toBe("46 KB");
    expect(formatBytes(1_000_000)).toBe("1 MB");
    expect(formatBytes(734_000_000)).toBe("734 MB");
    expect(formatBytes(1_000_000_000)).toBe("1.0 GB");
    expect(formatBytes(12_340_000_000)).toBe("12.3 GB");
    expect(formatBytes(2_500_000_000_000)).toBe("2500.0 GB");
  });

  it("never prints a thousand of the smaller unit", () => {
    expect(formatBytes(999_499)).toBe("999 KB");
    expect(formatBytes(999_500)).toBe("1 MB");
    expect(formatBytes(999_499_999)).toBe("999 MB");
    expect(formatBytes(999_500_000)).toBe("1.0 GB");
  });
});

describe("inviteState", () => {
  const now = new Date("2026-12-01T12:00:00.000Z");
  const later = timestamp(new Date("2026-12-08T12:00:00.000Z"));
  const earlier = timestamp(new Date("2026-11-30T12:00:00.000Z"));

  it("is open until the expiry moment", () => {
    expect(inviteState({ expiresAt: later }, now)).toBe("open");
    expect(inviteState({ expiresAt: timestamp(new Date(now.getTime() + 1)) }, now)).toBe("open");
  });

  it("is expired from the expiry moment on", () => {
    expect(inviteState({ expiresAt: timestamp(now) }, now)).toBe("expired");
    expect(inviteState({ expiresAt: earlier }, now)).toBe("expired");
  });

  it("is used once someone signed up with it, even after it expires", () => {
    expect(inviteState({ expiresAt: later, usedByUserId: "u1" }, now)).toBe("used");
    expect(inviteState({ expiresAt: earlier, usedByUserId: "u1" }, now)).toBe("used");
  });
});

describe("checkTitle", () => {
  it("trims and accepts 1 to 100 characters", () => {
    expect(checkTitle("  Friday night  ")).toEqual({ ok: true, title: "Friday night" });
    expect(checkTitle("x".repeat(100)).ok).toBe(true);
  });

  it("refuses empty and over-long names", () => {
    expect(checkTitle("   ").ok).toBe(false);
    expect(checkTitle("x".repeat(101)).ok).toBe(false);
  });
});

describe("errorReason", () => {
  it("has words for each tagged API error", () => {
    expect(errorReason(new NotFound({}))).toMatch(/no longer exists/);
    expect(errorReason(new BadRequest({}))).toMatch(/refused/);
    expect(errorReason(new Forbidden({}))).toMatch(/not allowed/);
  });

  it("uses the caller's wording for a refusal, but not for a missing thing", () => {
    expect(errorReason(new BadRequest({}), "Not that name.")).toBe("Not that name.");
    expect(errorReason(new Forbidden({}), "Not that role.")).toBe("Not that role.");
    expect(errorReason(new NotFound({}), "Not that name.")).toMatch(/no longer exists/);
  });

  it("passes on a message and falls back when there is none", () => {
    expect(errorReason(new Error("Failed to fetch"))).toBe("Failed to fetch");
    expect(errorReason(undefined)).toMatch(/went wrong/);
    expect(errorReason("boom")).toMatch(/went wrong/);
  });
});

describe("small helpers", () => {
  it("completes a path with the origin and leaves a full link alone", () => {
    expect(absoluteUrl("/signup?invite=abc", "https://clips.example")).toBe("https://clips.example/signup?invite=abc");
    expect(absoluteUrl("https://other.example/signup?invite=abc", "https://clips.example")).toBe(
      "https://other.example/signup?invite=abc",
    );
  });

  it("pluralises", () => {
    expect(plural(0, "clip")).toBe("0 clips");
    expect(plural(1, "clip")).toBe("1 clip");
    expect(plural(2, "session")).toBe("2 sessions");
  });
});

describe("overview changes", () => {
  it("counts clips across sessions", () => {
    expect(countClips(overview)).toBe(2);
  });

  it("renames only the named session or clip, without touching the original", () => {
    const renamed = renameSessionIn(overview, sessionA.id, "New");
    expect(renamed.sessions.map((s) => s.title)).toEqual(["New", sessionB.title]);
    expect(overview.sessions[0]?.title).toBe(sessionA.title);

    const clip = sessionA.clips[1]!;
    const clipRenamed = renameClipIn(overview, clip.id, "Other");
    expect(clipRenamed.sessions[0]?.clips.map((c) => c.title)).toEqual([sessionA.clips[0]!.title, "Other"]);
  });

  it("removes only the named session or clip", () => {
    expect(removeSessionFrom(overview, sessionA.id).sessions.map((s) => s.id)).toEqual([sessionB.id]);
    const without = removeClipFrom(overview, sessionA.clips[0]!.id);
    expect(without.sessions[0]?.clips.map((c) => c.id)).toEqual([sessionA.clips[1]!.id]);
    expect(without.sessions).toHaveLength(2);
  });

  it("warns with the clip count and the size", () => {
    expect(sessionDeleteWarning(sessionA)).toMatch(/All 2 of its clips are deleted with it/);
    expect(sessionDeleteWarning(sessionA)).toContain("3.2 GB");
    expect(sessionDeleteWarning({ ...sessionA, clips: sessionA.clips.slice(0, 1) })).toMatch(/Its 1 clip is deleted/);
    expect(sessionDeleteWarning(sessionB)).toMatch(/It has no clips\./);
  });
});
