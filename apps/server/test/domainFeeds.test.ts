/**
 * The session rules that arrived with the live room: publishing feeds, and
 * recordings that take their kind, label and owner from the feed they record.
 * The older session rules are in `domainSession.test.ts`.
 */
import { newId, type AssembledTrack, type Id } from "@smash-clips/core";
import { describe, expect, it } from "vitest";
import { draftToFact, type Decision } from "../src/domain/decision.ts";
import { decide, evolve, initial, type SessionCommand, type SessionState } from "../src/domain/session.ts";

const sessionId = newId();
const t0 = new Date("2026-11-30T20:00:00.000Z");
const later = (seconds: number) => new Date(t0.getTime() + seconds * 1000);

const start: SessionCommand = { type: "start", sessionId, title: "Game night", startedAt: t0 };
const end: SessionCommand = { type: "end", endedAt: later(3600) };
const feed = (feedId: Id, change: Partial<Extract<SessionCommand, { type: "publishFeed" }>> = {}): SessionCommand => ({
  type: "publishFeed",
  feedId,
  kind: "game",
  ownerUserId: "user-ada",
  ownerName: "Ada",
  label: "Switch",
  publishedAt: later(5),
  ...change,
});
/** A recording as the recorder reports it: it knows the file, not what the feed was. */
const bareTrack = (trackId: Id, change: Partial<Extract<SessionCommand, { type: "recordTrack" }>> = {}): SessionCommand => ({
  type: "recordTrack",
  trackId,
  startedAt: later(5),
  endedAt: later(65),
  file: `sessions/${sessionId}/original/${trackId}.mp4`,
  mimeType: "video/mp4",
  ...change,
});
const assembled = (trackId: Id): AssembledTrack => ({ trackId, kind: "game", label: "Game", offset: 0, original: "a.mp4", hasAudio: true });
const assemble = (trackId: Id): SessionCommand => ({ type: "assemble", duration: 3600, referenceTrackId: trackId, tracks: [assembled(trackId)] });

/** The state after these commands, each of which must be accepted. */
const after = (...commands: ReadonlyArray<SessionCommand>): SessionState =>
  commands.reduce((state, command) => {
    const decision = decide(state, command);
    if (decision._tag !== "Accepted") throw new Error(`${command.type} was not accepted: ${JSON.stringify(decision)}`);
    return decision.events.map(draftToFact).reduce(evolve, state);
  }, initial);

/** The single event a decision records. */
const only = (decision: Decision) => {
  if (decision._tag !== "Accepted" || decision.events.length !== 1) throw new Error(`expected one event: ${JSON.stringify(decision)}`);
  return { type: decision.events[0]!.definition.type, payload: decision.events[0]!.payload };
};

const rejected = expect.objectContaining({ _tag: "Rejected" });
const nothing = { _tag: "Accepted", events: [] };

describe("session: evolve with feeds", () => {
  it("remembers what a recording of the feed will need", () => {
    const feedId = newId();
    const state = evolve(after(start), {
      type: "FeedPublished",
      payload: { feedId, kind: "camera", ownerUserId: "user-sam", ownerName: "Sam", label: "Sam", publishedAt: "" as never },
    });
    expect(state).toMatchObject({ status: "recording", feeds: new Map([[feedId, { kind: "camera", label: "Sam", ownerUserId: "user-sam" }]]) });
  });

  it("keeps the first of two feeds with one id", () => {
    const feedId = newId();
    const state = after(start, feed(feedId));
    const again = evolve(state, {
      type: "FeedPublished",
      payload: { feedId, kind: "mic", ownerUserId: "user-sam", ownerName: "Sam", label: "Sam", publishedAt: "" as never },
    });
    expect(again).toBe(state);
  });

  it("ignores a feed on a stream that never started or was deleted", () => {
    const event = {
      type: "FeedPublished",
      payload: { feedId: newId(), kind: "mic", ownerUserId: "u", ownerName: "Ada", label: "Ada", publishedAt: "" as never },
    } as const;
    expect(evolve(initial, event)).toEqual({ status: "absent" });
    expect(evolve(after(start, { type: "delete" }), event)).toEqual({ status: "deleted" });
  });
});

describe("session: publishFeed", () => {
  it("records the feed with the time it was given", () => {
    const feedId = newId();
    expect(only(decide(after(start), feed(feedId)))).toEqual({
      type: "FeedPublished",
      payload: { feedId, kind: "game", ownerUserId: "user-ada", ownerName: "Ada", label: "Switch", publishedAt: "2026-11-30T20:00:05.000Z" },
    });
  });

  it("records nothing for a feed id the session already has, whatever else differs", () => {
    const feedId = newId();
    const state = after(start, feed(feedId));
    expect(decide(state, feed(feedId))).toEqual(nothing);
    expect(decide(state, feed(feedId, { kind: "mic", label: "Other" }))).toEqual(nothing);
    expect(only(decide(state, feed(newId()))).type).toBe("FeedPublished");
  });

  it("rejects a new feed once the session has ended or is assembled", () => {
    const trackId = newId();
    expect(decide(after(start, end), feed(newId()))).toEqual(rejected);
    expect(decide(after(start, end, assemble(trackId)), feed(newId()))).toEqual(rejected);
  });

  it("still records nothing for a known feed reported again after the end", () => {
    const feedId = newId();
    expect(decide(after(start, feed(feedId), end), feed(feedId))).toEqual(nothing);
  });

  it("answers NotFound when the session does not exist or was deleted", () => {
    expect(decide(initial, feed(newId()))).toEqual({ _tag: "NotFound" });
    expect(decide(after(start, { type: "delete" }), feed(newId()))).toEqual({ _tag: "NotFound" });
  });

  it("rejects a time that is not a date", () => {
    expect(decide(after(start), feed(newId(), { publishedAt: new Date(Number.NaN) }))).toEqual(rejected);
  });
});

describe("session: recordTrack with a published feed", () => {
  it("takes kind, label and owner from the feed whose id is the track's", () => {
    const feedId = newId();
    expect(only(decide(after(start, feed(feedId)), bareTrack(feedId)))).toEqual({
      type: "TrackRecorded",
      payload: {
        trackId: feedId,
        kind: "game",
        ownerUserId: "user-ada",
        label: "Switch",
        startedAt: "2026-11-30T20:00:05.000Z",
        endedAt: "2026-11-30T20:01:05.000Z",
        file: `sessions/${sessionId}/original/${feedId}.mp4`,
        mimeType: "video/mp4",
      },
    });
  });

  it("lets each value given explicitly win over the feed's, one at a time", () => {
    const feedId = newId();
    const state = after(start, feed(feedId));
    expect(only(decide(state, bareTrack(feedId, { kind: "camera" }))).payload).toMatchObject({ kind: "camera", label: "Switch", ownerUserId: "user-ada" });
    expect(only(decide(state, bareTrack(feedId, { label: "Dock" }))).payload).toMatchObject({ kind: "game", label: "Dock", ownerUserId: "user-ada" });
    expect(only(decide(state, bareTrack(feedId, { ownerUserId: "user-sam" }))).payload).toMatchObject({ kind: "game", label: "Switch", ownerUserId: "user-sam" });
  });

  it("does not borrow from a feed with another id", () => {
    const state = after(start, feed(newId()));
    expect(decide(state, bareTrack(newId()))).toEqual(rejected);
  });

  it("rejects a missing kind or a missing label when no feed has the track's id", () => {
    const state = after(start);
    expect(decide(state, bareTrack(newId()))).toEqual(rejected);
    expect(decide(state, bareTrack(newId(), { kind: "mic" }))).toEqual(rejected);
    expect(decide(state, bareTrack(newId(), { label: "Ada" }))).toEqual(rejected);
  });

  it("records a track with no feed when kind and label are given, with no owner unless one is given", () => {
    const state = after(start);
    const payload = only(decide(state, bareTrack(newId(), { kind: "mic", label: "Ada" }))).payload as object;
    expect(payload).toMatchObject({ kind: "mic", label: "Ada" });
    expect("ownerUserId" in payload).toBe(false);
    expect(only(decide(state, bareTrack(newId(), { kind: "mic", label: "Ada", ownerUserId: "user-ada" }))).payload).toMatchObject({ ownerUserId: "user-ada" });
  });

  it("records a feed's track after the session has ended, and rejects it once assembled", () => {
    const feedId = newId();
    expect(only(decide(after(start, feed(feedId), end), bareTrack(feedId))).payload).toMatchObject({ kind: "game", label: "Switch" });
    expect(decide(after(start, feed(feedId), end, assemble(feedId)), bareTrack(feedId))).toEqual(rejected);
  });

  it("keeps the older rules for a feed's track: reported twice, a different file, bad times", () => {
    const feedId = newId();
    const state = after(start, feed(feedId), bareTrack(feedId));
    expect(decide(state, bareTrack(feedId))).toEqual(nothing);
    expect(decide(state, bareTrack(feedId, { file: "elsewhere.mp4" }))).toEqual(rejected);
    const fresh = after(start, feed(feedId));
    expect(decide(fresh, bareTrack(feedId, { endedAt: later(4) }))).toEqual(rejected);
    expect(decide(fresh, bareTrack(feedId, { startedAt: new Date(Number.NaN) }))).toEqual(rejected);
  });
});
