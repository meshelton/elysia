/** Test data for the admin page tests (apps/web/test/admin*.test.*). Nothing in the app imports it. */
import { type AdminOverview, Id, type Invite, timestamp, type User } from "@smash-clips/core";

const id = (n: number) => Id.make(`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);

export const sessionA = {
  id: id(1),
  title: "Friday night",
  startedAt: timestamp(new Date("2026-11-20T01:00:00.000Z")),
  sizeBytes: 3_200_000_000,
  clips: [
    { id: id(11), title: "Triple kill", sizeBytes: 45_000_000 },
    { id: id(12), title: "The comeback", sizeBytes: 12_300_000 },
  ],
} satisfies AdminOverview["sessions"][number];

export const sessionB = {
  id: id(2),
  title: "Sunday warmup",
  startedAt: timestamp(new Date("2026-11-22T01:00:00.000Z")),
  sizeBytes: 800_000_000,
  clips: [],
} satisfies AdminOverview["sessions"][number];

export const overview: AdminOverview = { totalBytes: 4_057_300_000, sessions: [sessionA, sessionB] };

export const sam: User = { id: "u-sam", name: "Sam", email: "sam@example.com", role: "admin" };
export const kim: User = { id: "u-kim", name: "Kim", email: "kim@example.com", role: "member" };

const DAY = 86_400_000;
/** Invites placed around the real clock, because the page reads the time itself. */
export const invites = (now = Date.now()) => {
  const base = { role: "member" as const, createdAt: timestamp(new Date(now - 2 * DAY)) };
  return {
    open: { ...base, id: "inv-open", expiresAt: timestamp(new Date(now + 5 * DAY)) } satisfies Invite,
    used: { ...base, id: "inv-used", expiresAt: timestamp(new Date(now + 5 * DAY)), usedByUserId: "u-kim" } satisfies Invite,
    expired: { ...base, id: "inv-expired", role: "guest", expiresAt: timestamp(new Date(now - DAY)) } satisfies Invite,
  };
};
