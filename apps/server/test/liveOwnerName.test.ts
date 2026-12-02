import { describe, expect, it } from "vitest";

describe("a feed's owner name", () => {
  // Seen on a real LiveKit server: `track_published` carries the identity and an empty name.
  it("is filled in when the webhook came without one, and never overwritten", async () => {
    const { withOwnerName } = await import("../src/livekit/sessionWebhooks.ts");
    const event = { id: "e", kind: "track_published", room: "r", createdAtMs: 0, participant: { identity: "u1", name: "" } } as never;
    expect(withOwnerName(event, "Shelly").participant).toEqual({ identity: "u1", name: "Shelly" });
    expect(withOwnerName(event, undefined).participant).toEqual({ identity: "u1", name: "" });
    const named = { ...(event as object), participant: { identity: "u1", name: "From LiveKit" } } as never;
    expect(withOwnerName(named, "Shelly").participant).toEqual({ identity: "u1", name: "From LiveKit" });
  });
});
