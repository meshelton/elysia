/**
 * A media store backed by a local directory, for tests and local development.
 * `urlFor` returns the file's path, which ffmpeg opens directly. A browser
 * cannot, so local development serves the directory over HTTP separately.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { copyFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { MediaStore, MediaStoreError, type MediaObject, type MediaStoreShape } from "../services/MediaStore.ts";

const walk = async (directory: string): Promise<string[]> => {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(
    entries.map((entry) => {
      const path = join(directory, entry.name);
      return entry.isDirectory() ? walk(path) : Promise.resolve([path]);
    }),
  );
  return nested.flat();
};

export const makeMediaStoreLocal = (root: string): MediaStoreShape => {
  const base = resolve(root);
  const attempt = <A>(run: () => Promise<A>) =>
    Effect.tryPromise({ try: run, catch: (cause) => new MediaStoreError({ message: String(cause) }) });
  /** The file for a key. A key can never reach outside the root. */
  const pathOf = (key: string) => {
    const path = resolve(base, key);
    if (path !== base && !path.startsWith(base + sep)) throw new Error(`key escapes the store: ${key}`);
    return path;
  };
  const describe = async (path: string): Promise<MediaObject> => ({
    key: relative(base, path).split(sep).join("/"),
    sizeBytes: (await stat(path)).size,
  });

  return {
    urlFor: (key) => attempt(async () => (await stat(pathOf(key)), pathOf(key))),
    // A directory takes no uploads over HTTP. Rendering that needs a link
    // (the remote renderer) falls back to rendering in this process.
    uploadUrlFor: (key) => Effect.fail(new MediaStoreError({ message: `no upload link for ${key}: the local store is a directory` })),
    putFile: (key, path) =>
      attempt(async () => {
        const target = pathOf(key);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(path, target);
        return describe(target);
      }),
    list: (prefix) =>
      attempt(async () => {
        const all = await Promise.all((await walk(base)).map(describe));
        return all.filter((object) => object.key.startsWith(prefix)).sort((a, b) => a.key.localeCompare(b.key));
      }),
    deletePrefix: (prefix) =>
      attempt(async () => {
        if (prefix === "") throw new Error("refusing to delete the whole store");
        for (const path of await walk(base)) {
          if (relative(base, path).split(sep).join("/").startsWith(prefix)) await rm(path, { force: true });
        }
      }),
  };
};

export const MediaStoreLocal = (root: string): Layer.Layer<MediaStore> =>
  Layer.succeed(MediaStore, makeMediaStoreLocal(root));
