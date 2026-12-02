/**
 * Make a test session: generate media, make its previews, upload both, and
 * send the same commands a real night will send (DECISIONS.md D21).
 *
 * Running it again with the same session id changes nothing: track ids and
 * idempotency keys are derived from the session id, so the uploads land on
 * the same keys and every command is recognised as a repeat.
 */
import { Id, newId, type AssembledTrack, type Cause, type TrackKind } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { SessionCommands, type CommandError } from "../services/Commands.ts";
import { MediaStore, mediaKeys, type MediaStoreError } from "../services/MediaStore.ts";
import { MediaToolError, probe, type MediaInfo } from "./ffmpeg.ts";
import { generateSessionMedia } from "./generate.ts";
import { makeCameraPreview, makeGamePreview } from "./previews.ts";

export interface SeedOptions {
  /** Give the same id again to repeat a seed harmlessly. Default: a new id. */
  readonly sessionId?: Id;
  readonly title?: string;
  /** Seconds of media. Default 4. */
  readonly duration?: number;
  /** One camera per label. Default two. */
  readonly cameras?: ReadonlyArray<string>;
  /** Whose camera each one is, in the order of `cameras`: user ids, or undefined for nobody's. Default nobody's. */
  readonly cameraOwners?: ReadonlyArray<string | undefined>;
  /** One mic per label. Default two. */
  readonly mics?: ReadonlyArray<string>;
  /** When the night began. Default: `duration` seconds ago. */
  readonly startedAt?: Date;
  readonly moduleId?: string;
}

export type SeedError = MediaToolError | MediaStoreError | CommandError;

/**
 * A UUID that is always the same for the same session and name, so a
 * repeated seed reuses its track ids. (A name-based UUID, version 5 in
 * shape, hashed with SHA-256.)
 */
export const derivedId = (sessionId: Id, name: string): Id => {
  const bytes = createHash("sha256").update(`${sessionId}/${name}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return Id.make(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`);
};

/** The idempotency key of one of the seed's commands. */
export const seedKey = (sessionId: Id, step: string): string => `seed:${sessionId}:${step}`;

/** Where on the timeline the seed puts its markers: a quarter, half and three quarters through. */
export const seedMarkers = (duration: number): ReadonlyArray<{ readonly at: number; readonly label: string }> =>
  [0.25, 0.5, 0.75].map((fraction, index) => ({
    at: Math.round(duration * fraction * 1000) / 1000,
    label: `Test marker ${index + 1}`,
  }));

const MIME_TYPES: Readonly<Record<string, string>> = { mp4: "video/mp4", ogg: "audio/ogg" };

/** One generated file, with everything the commands say about it. */
interface SeedTrack {
  readonly trackId: Id;
  readonly kind: TrackKind;
  readonly label: string;
  readonly path: string;
  readonly extension: string;
  readonly info: MediaInfo;
  /** The local preview file, for tracks that get one. */
  readonly previewPath?: string;
  readonly ownerUserId?: string;
}

/**
 * How a track is described once the session is assembled. Sizes, frame
 * rate and whether there is audio are what ffprobe found in the original,
 * never what the generator was asked for.
 */
export const assembledTrack = (
  sessionId: Id,
  track: Pick<SeedTrack, "trackId" | "kind" | "label" | "extension" | "info"> & {
    readonly previewPath?: string;
    readonly ownerUserId?: string;
  },
): AssembledTrack => ({
  trackId: track.trackId,
  kind: track.kind,
  label: track.label,
  ...(track.ownerUserId === undefined ? {} : { ownerUserId: track.ownerUserId }),
  // Generated tracks all start at the same instant.
  offset: 0,
  original: mediaKeys.original(sessionId, track.trackId, track.extension),
  ...(track.previewPath === undefined ? {} : { preview: mediaKeys.preview(sessionId, track.trackId) }),
  ...(track.info.video === undefined
    ? {}
    : { width: track.info.video.width, height: track.info.video.height, fps: track.info.video.fps }),
  hasAudio: track.info.audio.length > 0,
});

export const seedSession = (
  options: SeedOptions = {},
): Effect.Effect<Id, SeedError, SessionCommands | MediaStore> =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "smash-clips-seed-"))),
    (directory) => seedIn(directory, options),
    (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
  );

const seedIn = (directory: string, options: SeedOptions) =>
  Effect.gen(function* () {
    const commands = yield* SessionCommands;
    const store = yield* MediaStore;
    const sessionId = options.sessionId ?? newId();
    const cause: Cause = { _tag: "System" };
    const context = (step: string) => ({ cause, idempotencyKey: seedKey(sessionId, step) });

    const media = yield* generateSessionMedia({
      directory,
      ...(options.duration === undefined ? {} : { duration: options.duration }),
      ...(options.cameras === undefined ? {} : { cameras: options.cameras }),
      ...(options.mics === undefined ? {} : { mics: options.mics }),
    });

    // Previews. The game's carries every mic, which is why mics get none.
    const gamePreview = join(directory, "preview-game.mp4");
    yield* makeGamePreview({
      game: media.game.path,
      mics: media.mics.map((mic) => ({ path: mic.path, offset: 0 })),
      output: gamePreview,
    });
    const cameraPreviews = yield* Effect.forEach(media.cameras, (camera, index) => {
      const output = join(directory, `preview-camera-${index}.mp4`);
      return Effect.as(makeCameraPreview({ camera: camera.path, output }), output);
    });

    const describe = (kind: TrackKind, name: string, label: string, path: string, previewPath?: string, ownerUserId?: string) =>
      Effect.map(
        probe(path),
        (info): SeedTrack => ({
          trackId: derivedId(sessionId, name),
          kind,
          label,
          path,
          extension: extname(path).slice(1),
          info,
          ...(previewPath === undefined ? {} : { previewPath }),
          ...(ownerUserId === undefined ? {} : { ownerUserId }),
        }),
      );
    const game = yield* describe("game", "game", "Game", media.game.path, gamePreview);
    const tracks: ReadonlyArray<SeedTrack> = [
      game,
      ...(yield* Effect.forEach(media.cameras, (camera, index) =>
        describe("camera", `camera-${index}`, camera.label, camera.path, cameraPreviews[index], options.cameraOwners?.[index]),
      )),
      ...(yield* Effect.forEach(media.mics, (mic, index) => describe("mic", `mic-${index}`, mic.label, mic.path))),
    ];

    // Upload everything before any command, so no event ever names a file
    // that is not there.
    yield* Effect.forEach(tracks, (track) =>
      Effect.gen(function* () {
        const contentType = MIME_TYPES[track.extension];
        yield* store.putFile(
          mediaKeys.original(sessionId, track.trackId, track.extension),
          track.path,
          contentType === undefined ? {} : { contentType },
        );
        if (track.previewPath !== undefined) {
          yield* store.putFile(mediaKeys.preview(sessionId, track.trackId), track.previewPath, {
            contentType: "video/mp4",
          });
        }
      }),
    );

    // The session's length is the game's, as measured.
    const duration = game.info.duration;
    const startedAt = options.startedAt ?? new Date(Date.now() - duration * 1000);
    const endedAt = new Date(startedAt.getTime() + duration * 1000);

    yield* commands.start(
      {
        sessionId,
        title: options.title ?? "Test session",
        startedAt,
        ...(options.moduleId === undefined ? {} : { moduleId: options.moduleId }),
      },
      context("start"),
    );
    yield* Effect.forEach(tracks, (track) =>
      commands.recordTrack(
        sessionId,
        {
          trackId: track.trackId,
          kind: track.kind,
          label: track.label,
          ...(track.ownerUserId === undefined ? {} : { ownerUserId: track.ownerUserId }),
          startedAt,
          endedAt: new Date(startedAt.getTime() + track.info.duration * 1000),
          file: mediaKeys.original(sessionId, track.trackId, track.extension),
          mimeType: MIME_TYPES[track.extension] ?? "application/octet-stream",
        },
        context(`track:${track.trackId}`),
      ),
    );
    yield* Effect.forEach(seedMarkers(duration), (marker, index) =>
      commands.addMarker(sessionId, { ...marker, source: "seed" }, context(`marker:${index}`)),
    );
    yield* commands.end(sessionId, { endedAt }, context("end"));
    yield* commands.assemble(
      sessionId,
      {
        duration,
        referenceTrackId: game.trackId,
        tracks: tracks.map((track) => assembledTrack(sessionId, track)),
      },
      context("assemble"),
    );

    return sessionId;
  });
