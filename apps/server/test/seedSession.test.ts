// Seeding a whole test session against a local media store and a fake of
// SessionCommands that writes down every call.
import { AssembledTrack, Id, newId, type Id as IdType } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseSeedArgs, seedCli } from "../src/seed/cli.ts";
import { probe } from "../src/seed/ffmpeg.ts";
import { assembledTrack, derivedId, seedMarkers, seedSession } from "../src/seed/seedSession.ts";
import { Rejected, SessionCommands, type CommandContext, type SessionCommandsShape } from "../src/services/Commands.ts";
import { MediaStore, mediaKeys } from "../src/services/MediaStore.ts";
import { makeMediaStoreLocal } from "../src/testing/MediaStoreLocal.ts";

interface Call {
  readonly command: string;
  readonly sessionId: string;
  readonly input: any;
  readonly context: CommandContext;
}

/** A SessionCommands that only records what it was asked. `failOn` makes one command fail. */
const recordingCommands = (failOn?: string) => {
  const calls: Call[] = [];
  const note = (command: string, sessionId: string, input: unknown, context: CommandContext) =>
    command === failOn
      ? Effect.fail(new Rejected({ reason: `${command} refused` }))
      : Effect.sync(() => void calls.push({ command, sessionId, input, context }));
  const commands: SessionCommandsShape = {
    start: (input, context) => note("start", input.sessionId, input, context),
    publishFeed: (sessionId, input, context) => note("publishFeed", sessionId, input, context),
    recordTrack: (sessionId, input, context) => note("recordTrack", sessionId, input, context),
    addMarker: (sessionId, input, context) => Effect.as(note("addMarker", sessionId, input, context), newId()),
    end: (sessionId, input, context) => note("end", sessionId, input, context),
    assemble: (sessionId, input, context) => note("assemble", sessionId, input, context),
    reassemble: (sessionId, input, context) => note("reassemble", sessionId, input, context),
    rename: (sessionId, input, context) => note("rename", sessionId, input, context),
    delete: (sessionId, context) => note("delete", sessionId, {}, context),
  };
  return { calls, commands };
};

// seedSession's working directory is made under the system temporary
// directory. Pointing that at a directory of our own shows whether it
// cleans up, without being confused by other programs' files.
const scratch = mkdtempSync(join(tmpdir(), "seed-session-test-"));
const realTmp = process.env.TMPDIR;
beforeAll(() => void (process.env.TMPDIR = scratch));
afterAll(() => {
  if (realTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = realTmp;
  rmSync(scratch, { recursive: true, force: true });
});

const storeRoot = () => mkdtempSync(join(realTmp ?? "/tmp", "seed-store-test-"));

const seed = (
  options: Parameters<typeof seedSession>[0],
  fake: ReturnType<typeof recordingCommands>,
  root: string,
) =>
  Effect.runPromise(
    seedSession(options).pipe(
      Effect.provideService(SessionCommands, fake.commands),
      Effect.provideService(MediaStore, makeMediaStoreLocal(root)),
    ),
  );

describe("seedSession", () => {
  const sessionId = newId();
  const startedAt = new Date("2026-11-30T20:00:00.000Z");
  const options = { sessionId, title: "Friday", duration: 2, cameras: ["Ann", "Bo"], mics: ["Ann mic"], startedAt };
  const root = storeRoot();
  const store = makeMediaStoreLocal(root);
  const fake = recordingCommands();
  let returned: IdType;
  let stored: string[];

  beforeAll(async () => {
    returned = await seed(options, fake, root);
    stored = (await Effect.runPromise(store.list(""))).map((object) => object.key);
  }, 60_000);

  const trackIds = {
    game: derivedId(sessionId, "game"),
    ann: derivedId(sessionId, "camera-0"),
    bo: derivedId(sessionId, "camera-1"),
    mic: derivedId(sessionId, "mic-0"),
  };

  it("returns the session id and removes its temporary directory", () => {
    expect(returned).toBe(sessionId);
    expect(readdirSync(scratch)).toEqual([]);
  });

  it("uploads every original and every preview to its key, and nothing else", () => {
    expect(stored).toEqual(
      [
        mediaKeys.original(sessionId, trackIds.game, "mp4"),
        mediaKeys.original(sessionId, trackIds.ann, "mp4"),
        mediaKeys.original(sessionId, trackIds.bo, "mp4"),
        mediaKeys.original(sessionId, trackIds.mic, "ogg"),
        mediaKeys.preview(sessionId, trackIds.game),
        mediaKeys.preview(sessionId, trackIds.ann),
        mediaKeys.preview(sessionId, trackIds.bo),
      ].sort((a, b) => a.localeCompare(b)),
    );
  });

  it("uploads the real files: originals as generated, previews as previews", async () => {
    const at = (key: string) => Effect.runPromise(Effect.flatMap(store.urlFor(key), probe));
    expect((await at(mediaKeys.original(sessionId, trackIds.game, "mp4"))).video).toMatchObject({ width: 1280, height: 720 });
    expect((await at(mediaKeys.original(sessionId, trackIds.ann, "mp4"))).video).toMatchObject({ width: 640, height: 480 });
    expect((await at(mediaKeys.original(sessionId, trackIds.mic, "ogg"))).audio.map((a) => a.codec)).toEqual(["opus"]);
    const gamePreview = await at(mediaKeys.preview(sessionId, trackIds.game));
    expect(gamePreview.video).toMatchObject({ height: 720 });
    expect(gamePreview.audio.map((a) => a.codec)).toEqual(["aac"]);
    const cameraPreview = await at(mediaKeys.preview(sessionId, trackIds.bo));
    expect(cameraPreview.video).toMatchObject({ height: 360 });
    expect(cameraPreview.audio).toEqual([]);
  });

  it("sends the commands of a real night, in order, all for this session", () => {
    expect(fake.calls.map((call) => call.command)).toEqual([
      "start",
      "recordTrack", "recordTrack", "recordTrack", "recordTrack",
      "addMarker", "addMarker", "addMarker",
      "end",
      "assemble",
    ]);
    expect(new Set(fake.calls.map((call) => call.sessionId))).toEqual(new Set([sessionId]));
    expect(fake.calls[0]!.input).toEqual({ sessionId, title: "Friday", startedAt });
  });

  it("records one track per file, pointing at an uploaded original", () => {
    const recorded = fake.calls.filter((call) => call.command === "recordTrack").map((call) => call.input);
    expect(recorded.map((track) => [track.trackId, track.kind, track.label, track.mimeType])).toEqual([
      [trackIds.game, "game", "Game", "video/mp4"],
      [trackIds.ann, "camera", "Ann", "video/mp4"],
      [trackIds.bo, "camera", "Bo", "video/mp4"],
      [trackIds.mic, "mic", "Ann mic", "audio/ogg"],
    ]);
    for (const track of recorded) {
      expect(stored).toContain(track.file);
      expect(track.file).toContain("/original/");
      expect(track.startedAt).toEqual(startedAt);
      // Each track ends its own measured length after it started.
      expect((track.endedAt.getTime() - startedAt.getTime()) / 1000).toBeCloseTo(2, 1);
    }
  });

  it("adds markers from the seed, inside the session", () => {
    const markers = fake.calls.filter((call) => call.command === "addMarker").map((call) => call.input);
    expect(markers.map((marker) => marker.source)).toEqual(["seed", "seed", "seed"]);
    expect(markers.map((marker) => marker.at)).toEqual([0.5, 1, 1.5]);
    expect(new Set(markers.map((marker) => marker.label)).size).toBe(3);
  });

  it("ends the session one game-length after it started", () => {
    const { input: assembled } = fake.calls.find((call) => call.command === "assemble")!;
    const { input: ended } = fake.calls.find((call) => call.command === "end")!;
    expect(ended.endedAt.getTime()).toBe(startedAt.getTime() + assembled.duration * 1000);
  });

  it("assembles with the game as the reference and the values ffprobe reports", async () => {
    const { input } = fake.calls.find((call) => call.command === "assemble")!;
    const gameInfo = await Effect.runPromise(
      Effect.flatMap(store.urlFor(mediaKeys.original(sessionId, trackIds.game, "mp4")), probe),
    );
    // The measured length, which is close to what was asked but is not assumed to be it.
    expect(input.duration).toBe(gameInfo.duration);
    expect(input.duration).toBeCloseTo(2, 1);
    expect(input.referenceTrackId).toBe(trackIds.game);
    expect(input.tracks).toEqual([
      {
        trackId: trackIds.game, kind: "game", label: "Game", offset: 0,
        original: mediaKeys.original(sessionId, trackIds.game, "mp4"),
        preview: mediaKeys.preview(sessionId, trackIds.game),
        width: 1280, height: 720, fps: 30, hasAudio: true,
      },
      {
        trackId: trackIds.ann, kind: "camera", label: "Ann", offset: 0,
        original: mediaKeys.original(sessionId, trackIds.ann, "mp4"),
        preview: mediaKeys.preview(sessionId, trackIds.ann),
        width: 640, height: 480, fps: 30, hasAudio: false,
      },
      {
        trackId: trackIds.bo, kind: "camera", label: "Bo", offset: 0,
        original: mediaKeys.original(sessionId, trackIds.bo, "mp4"),
        preview: mediaKeys.preview(sessionId, trackIds.bo),
        width: 640, height: 480, fps: 30, hasAudio: false,
      },
      {
        trackId: trackIds.mic, kind: "mic", label: "Ann mic", offset: 0,
        original: mediaKeys.original(sessionId, trackIds.mic, "ogg"),
        hasAudio: true,
      },
    ]);
  });

  it("assembles only tracks the event schema accepts and whose files are in the store", () => {
    const { input } = fake.calls.find((call) => call.command === "assemble")!;
    for (const track of input.tracks) {
      expect(Schema.is(AssembledTrack)(track)).toBe(true);
      expect(stored).toContain(track.original);
      if (track.preview !== undefined) expect(stored).toContain(track.preview);
    }
  });

  it("gives every command its own idempotency key, made from the session id", () => {
    const keys = fake.calls.map((call) => call.context.idempotencyKey);
    expect(new Set(keys).size).toBe(fake.calls.length);
    for (const key of keys) expect(key).toContain(sessionId);
    expect(fake.calls.every((call) => call.context.cause._tag === "System")).toBe(true);
  });

  it("sends the same keys, ids and files when run again for the same session", async () => {
    const again = recordingCommands();
    await seed({ ...options, startedAt: new Date("2026-12-01T09:00:00.000Z") }, again, root);
    expect(again.calls.map((call) => [call.command, call.context.idempotencyKey])).toEqual(
      fake.calls.map((call) => [call.command, call.context.idempotencyKey]),
    );
    expect(again.calls.at(-1)!.input.tracks.map((track: AssembledTrack) => [track.trackId, track.original, track.preview])).toEqual(
      fake.calls.at(-1)!.input.tracks.map((track: AssembledTrack) => [track.trackId, track.original, track.preview]),
    );
    // The second run overwrote the same objects instead of adding new ones.
    expect((await Effect.runPromise(store.list(""))).map((object) => object.key)).toEqual(stored);
  }, 60_000);

  it("uses different keys and track ids for a different session", async () => {
    const other = recordingCommands();
    const otherId = await seed({ duration: 1, cameras: [], mics: [] }, other, storeRoot());
    expect(otherId).not.toBe(sessionId);
    expect(Schema.is(Id)(otherId)).toBe(true);
    const ours = new Set(fake.calls.map((call) => call.context.idempotencyKey));
    expect(other.calls.some((call) => ours.has(call.context.idempotencyKey))).toBe(false);
    // No cameras and no mics: just the game, and a default title.
    expect(other.calls.map((call) => call.command)).toEqual(["start", "recordTrack", "addMarker", "addMarker", "addMarker", "end", "assemble"]);
    expect(other.calls[0]!.input.title).toBe("Test session");
    expect(other.calls.at(-1)!.input.tracks.map((track: AssembledTrack) => track.trackId)).toEqual([derivedId(otherId, "game")]);
  }, 60_000);

  it("fails with the command's error, and still removes its temporary directory", async () => {
    const failing = recordingCommands("recordTrack");
    const exit = await Effect.runPromiseExit(
      seedSession({ duration: 1, cameras: [], mics: [] }).pipe(
        Effect.flip,
        Effect.provideService(SessionCommands, failing.commands),
        Effect.provideService(MediaStore, makeMediaStoreLocal(storeRoot())),
      ),
    );
    expect(exit._tag === "Success" && exit.value).toMatchObject({ _tag: "Rejected", reason: "recordTrack refused" });
    expect(failing.calls.map((call) => call.command)).toEqual(["start"]);
    expect(readdirSync(scratch)).toEqual([]);
  }, 60_000);
});

describe("seed helpers", () => {
  it("derives a stable, valid id per session and name", () => {
    const a = newId();
    expect(derivedId(a, "game")).toBe(derivedId(a, "game"));
    expect(derivedId(a, "game")).not.toBe(derivedId(a, "camera-0"));
    expect(derivedId(a, "game")).not.toBe(derivedId(newId(), "game"));
    expect(Schema.is(Id)(derivedId(a, "game"))).toBe(true);
    expect(derivedId(a, "game")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("spreads markers through the session", () => {
    expect(seedMarkers(10).map((marker) => marker.at)).toEqual([2.5, 5, 7.5]);
  });

  it("describes a track from its probe result, with no size for audio and no preview unless one was made", () => {
    const sessionId = newId();
    const trackId = newId();
    expect(
      assembledTrack(sessionId, {
        trackId, kind: "game", label: "Game", extension: "mp4", previewPath: "/tmp/p.mp4",
        info: { duration: 5, video: { codec: "h264", width: 1920, height: 1080, fps: 59.94 }, audio: [] },
      }),
    ).toEqual({
      trackId, kind: "game", label: "Game", offset: 0,
      original: `sessions/${sessionId}/original/${trackId}.mp4`,
      preview: `sessions/${sessionId}/preview/${trackId}.mp4`,
      width: 1920, height: 1080, fps: 59.94,
      // This game file has no audio stream, and the track says so.
      hasAudio: false,
    });
    expect(
      assembledTrack(sessionId, {
        trackId, kind: "mic", label: "Ann", extension: "ogg",
        info: { duration: 5, video: undefined, audio: [{ codec: "opus", channels: 1 }] },
      }),
    ).toEqual({ trackId, kind: "mic", label: "Ann", offset: 0, original: `sessions/${sessionId}/original/${trackId}.ogg`, hasAudio: true });
  });
});

describe("seed command line", () => {
  it("reads title, duration, cameras, mics, session and module", () => {
    const sessionId = newId();
    expect(
      parseSeedArgs(["--title", "Friday night", "--duration", "12.5", "--cameras", "3", "--mics", "1", "--session", sessionId, "--module", "stub"]),
    ).toEqual({
      title: "Friday night",
      duration: 12.5,
      cameras: ["Camera 1", "Camera 2", "Camera 3"],
      mics: ["Mic 1"],
      sessionId,
      moduleId: "stub",
    });
  });

  it("leaves out what was not given, so the seed's defaults apply, and allows zero cameras", () => {
    expect(parseSeedArgs([])).toEqual({});
    expect(parseSeedArgs(["--cameras", "0"])).toEqual({ cameras: [] });
  });

  it("explains a bad option instead of guessing", () => {
    expect(parseSeedArgs(["--duration", "long"])).toMatch(/--duration/);
    expect(parseSeedArgs(["--duration", "0"])).toMatch(/--duration/);
    expect(parseSeedArgs(["--cameras", "2.5"])).toMatch(/--cameras/);
    expect(parseSeedArgs(["--mics", "-1"])).toEqual(expect.any(String));
    expect(parseSeedArgs(["--mics", "99"])).toMatch(/--mics/);
    expect(parseSeedArgs(["--session", "abc"])).toMatch(/UUID/);
    expect(parseSeedArgs(["--title", ""])).toMatch(/--title/);
    expect(parseSeedArgs(["--colour", "red"])).toMatch(/colour/);
    expect(parseSeedArgs(["extra"])).toEqual(expect.any(String));
  });

  const layerOf = (fake: ReturnType<typeof recordingCommands>, root: string) =>
    Layer.mergeAll(Layer.succeed(SessionCommands, fake.commands), Layer.succeed(MediaStore, makeMediaStoreLocal(root)));

  it("fails with the usage text for bad options, before doing anything", async () => {
    const fake = recordingCommands();
    const root = storeRoot();
    const error = await Effect.runPromise(Effect.flip(seedCli(layerOf(fake, root), ["--cameras", "many"])));
    expect(error).toMatchObject({ _tag: "SeedUsageError" });
    expect(error.message).toMatch(/--cameras must be[\s\S]*--title <text>/);
    expect(fake.calls).toEqual([]);
    expect(readdirSync(root)).toEqual([]);
  });

  it("seeds a session with the options given, against the Layers given", async () => {
    const fake = recordingCommands();
    const root = storeRoot();
    const sessionId = await Effect.runPromise(
      seedCli(layerOf(fake, root), ["--title", "From the CLI", "--duration", "1", "--cameras", "1", "--mics", "0"]),
    );
    expect(fake.calls[0]!.input).toMatchObject({ sessionId, title: "From the CLI" });
    const assembled = fake.calls.at(-1)!;
    expect(assembled.command).toBe("assemble");
    expect(assembled.input.duration).toBeCloseTo(1, 1);
    expect(assembled.input.tracks.map((track: AssembledTrack) => [track.kind, track.label])).toEqual([
      ["game", "Game"],
      ["camera", "Camera 1"],
    ]);
    expect((await Effect.runPromise(makeMediaStoreLocal(root).list(mediaKeys.session(sessionId)))).length).toBe(4);
  }, 60_000);
});
