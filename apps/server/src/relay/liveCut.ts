/**
 * Cutting a stretch of a night from the relay's live pieces into one file:
 * the thin part around `livePieces.ts`. It reads the manifests and indexes
 * the relay writes, fetches the pieces a range needs, runs ffmpeg and
 * uploads the result. Everything it decides is decided by the plain
 * functions there.
 */
import { relayKeys, RelayLiveIndex, RelayTrackManifest, type RelayTrackFacts } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ffmpeg, type MediaToolError } from "../seed/ffmpeg.ts";
import { MediaStoreError, type MediaObject, type MediaStoreShape } from "../services/MediaStore.ts";
import {
  baseSecondsFor,
  joinPieces,
  liveRangeArgs,
  movedEarlier,
  piecesByPart,
  type LiveCutInput,
  type LiveTrack,
} from "./livePieces.ts";

/**
 * An object's bytes, read through the store's link: over HTTP from the
 * bucket, or straight from the disk for the local store, whose links are
 * paths. The link never leaves this function.
 */
export const readObject = (media: MediaStoreShape, key: string): Effect.Effect<Uint8Array, MediaStoreError> =>
  Effect.flatMap(media.urlFor(key, { expiresInSeconds: 300 }), (link) =>
    Effect.tryPromise({
      try: async (signal): Promise<Uint8Array> => {
        if (!/^https?:/i.test(link)) return readFile(link, { signal });
        const response = await fetch(link, { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
        if (!response.ok) throw new Error(`status ${response.status}`);
        return new Uint8Array(await response.arrayBuffer());
      },
      // The key, never the link: the link is signed.
      catch: (cause) =>
        new MediaStoreError({ message: `could not read ${key}: ${cause instanceof Error ? cause.message.split("\n")[0] : "failed"}` }),
    }),
  );

/** An object as JSON of a known shape, or undefined when it is not there or is not that. */
const readJson = <S extends Schema.Top>(media: MediaStoreShape, key: string, schema: S) =>
  Effect.gen(function* () {
    const found = (yield* media.list(key)).some((object) => object.key === key);
    if (!found) return undefined;
    const text = new TextDecoder().decode(yield* readObject(media, key));
    try {
      const decoded = Schema.decodeUnknownOption(schema as unknown as Schema.Codec<S["Type"]>)(JSON.parse(text));
      return decoded._tag === "Some" ? decoded.value : undefined;
    } catch {
      // Caught half-written, or not ours: as good as not there, for now.
      return undefined;
    }
  });

/** Every track the relay has a manifest for in this room, and the live index of each that has one. */
export const readLiveTracks = (media: MediaStoreShape, room: string) =>
  Effect.gen(function* () {
    const tracks: Array<RelayTrackFacts> = [];
    const indexes = new Map<string, RelayLiveIndex>();
    for (const object of yield* media.list(relayKeys.manifestPrefix(room))) {
      const manifest = yield* readJson(media, object.key, RelayTrackManifest);
      if (manifest === undefined || manifest.track.room !== room) continue;
      tracks.push(manifest.track);
      const index = yield* readJson(media, relayKeys.liveIndex(room, manifest.track.id), RelayLiveIndex);
      if (index !== undefined) indexes.set(manifest.track.id, index);
    }
    return { tracks, indexes };
  });

export interface LiveCutRequest {
  readonly room: string;
  readonly tracks: ReadonlyArray<LiveTrack>;
  /** The range, in Unix milliseconds on the relay's clock. */
  readonly fromMs: number;
  readonly toMs: number;
  /** Where the cut goes in the bucket. */
  readonly outputKey: string;
  /** Where temporary files go. Default: the system's temporary directory. */
  readonly tempRoot?: string;
}

/**
 * Cuts the range and uploads it. Undefined when, on a second look, no game
 * picture has any piece in the range (the pieces were deleted meanwhile).
 * Doing it twice writes the same key.
 */
export const cutLiveRange = (
  media: MediaStoreShape,
  request: LiveCutRequest,
): Effect.Effect<MediaObject | undefined, MediaStoreError | MediaToolError> =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(request.tempRoot ?? tmpdir(), "live-cut-"))),
    (directory) =>
      Effect.gen(function* () {
        const base = baseSecondsFor(request.fromMs);
        const inputs: Array<LiveCutInput> = [];
        for (const track of request.tracks) {
          const index = yield* readJson(media, relayKeys.liveIndex(request.room, track.trackId), RelayLiveIndex);
          const prefix = relayKeys.liveTrackPrefix(request.room, track.trackId);
          // Only this track's own pieces: an index cannot point the reader elsewhere in the bucket.
          const pieces = (index?.pieces ?? []).filter((piece) => piece.key.startsWith(prefix));
          for (const part of piecesByPart(pieces, request.fromMs, request.toMs)) {
            const bodies: Array<Uint8Array> = [];
            for (const piece of part) bodies.push(yield* readObject(media, piece.key));
            const path = join(directory, `${inputs.length}.mp4`);
            const file = movedEarlier(joinPieces(bodies), base);
            yield* Effect.promise(() => writeFile(path, file));
            inputs.push({ path, media: track.media });
          }
        }
        if (!inputs.some((input) => input.media === "video")) return undefined;
        const output = join(directory, "cut.mp4");
        yield* ffmpeg(
          liveRangeArgs({ inputs, start: request.fromMs / 1000 - base, end: request.toMs / 1000 - base, output }),
        );
        return yield* media.putFile(request.outputKey, output, { contentType: "video/mp4" });
      }),
    // Whatever happened, the temporary files go.
    (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
  );
