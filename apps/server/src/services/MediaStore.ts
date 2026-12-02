/** The media bucket: originals, previews and clips. Keys are laid out as in DESIGN.md. */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class MediaStoreError extends Schema.TaggedError<MediaStoreError>()("MediaStoreError", {
  message: Schema.String,
}) {}

export interface MediaObject {
  readonly key: string;
  readonly sizeBytes: number;
}

export interface UploadLink {
  readonly url: string;
  /** Lower-case header names. The signature covers them, so they must be sent as given. */
  readonly headers: Readonly<Record<string, string>>;
}

export interface MediaStoreShape {
  /**
   * A link that reads the object for `expiresInSeconds` (default one hour).
   * Browsers stream from it, and ffmpeg reads inputs through it, fetching
   * only the bytes it needs.
   */
  readonly urlFor: (
    key: string,
    options?: { readonly expiresInSeconds?: number; readonly downloadAs?: string },
  ) => Effect.Effect<string, MediaStoreError>;
  /**
   * A link that takes one HTTP PUT of the object's bytes for
   * `expiresInSeconds` (default one hour), and the headers the PUT must
   * carry. The clip renderer uploads its result through it, so it never
   * holds the bucket's keys.
   */
  readonly uploadUrlFor: (
    key: string,
    options?: { readonly expiresInSeconds?: number; readonly contentType?: string },
  ) => Effect.Effect<UploadLink, MediaStoreError>;
  /** Upload a local file. */
  readonly putFile: (
    key: string,
    path: string,
    options?: { readonly contentType?: string },
  ) => Effect.Effect<MediaObject, MediaStoreError>;
  /** Everything under a prefix, e.g. `sessions/<id>/`. */
  readonly list: (prefix: string) => Effect.Effect<ReadonlyArray<MediaObject>, MediaStoreError>;
  /** Delete everything under a prefix. Deleting nothing is fine. */
  readonly deletePrefix: (prefix: string) => Effect.Effect<void, MediaStoreError>;
}

export class MediaStore extends Context.Service<MediaStore, MediaStoreShape>()("SmashClips.MediaStore") {}

/** Where things live in the bucket. */
export const mediaKeys = {
  session: (sessionId: string) => `sessions/${sessionId}/`,
  original: (sessionId: string, trackId: string, extension: string) =>
    `sessions/${sessionId}/original/${trackId}.${extension}`,
  preview: (sessionId: string, trackId: string) => `sessions/${sessionId}/preview/${trackId}.mp4`,
  /** A match cut from the relay's live pieces while its night was still going (`matches/MatchWatchableWorkflow.ts`). */
  liveMatch: (sessionId: string, matchId: string) => `sessions/${sessionId}/matches/${matchId}.mp4`,
  clipFolder: (clipId: string) => `clips/${clipId}/`,
  clip: (clipId: string, niceName: string) => `clips/${clipId}/${niceName}.mp4`,
} as const;
