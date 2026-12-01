import * as Effect from "effect/Effect";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { mediaKeys } from "../src/services/MediaStore.ts";
import { makeMediaStoreLocal } from "../src/testing/MediaStoreLocal.ts";

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), "media-"));
  const source = join(mkdtempSync(join(tmpdir(), "src-")), "file.bin");
  writeFileSync(source, "12345");
  return { store: makeMediaStoreLocal(root), source };
};

it("stores a file under its key and hands back something ffmpeg can open", async () => {
  const { store, source } = setup();
  const key = mediaKeys.original("s1", "t1", "mp4");
  expect(await Effect.runPromise(store.putFile(key, source))).toEqual({ key: "sessions/s1/original/t1.mp4", sizeBytes: 5 });
  expect(readFileSync(await Effect.runPromise(store.urlFor(key)), "utf8")).toBe("12345");
});

it("lists and deletes by prefix, and leaves other prefixes alone", async () => {
  const { store, source } = setup();
  for (const key of [mediaKeys.original("s1", "a", "mp4"), mediaKeys.preview("s1", "a"), mediaKeys.original("s2", "b", "mp4")]) {
    await Effect.runPromise(store.putFile(key, source));
  }
  expect((await Effect.runPromise(store.list(mediaKeys.session("s1")))).map((o) => o.key)).toEqual([
    "sessions/s1/original/a.mp4",
    "sessions/s1/preview/a.mp4",
  ]);
  await Effect.runPromise(store.deletePrefix(mediaKeys.session("s1")));
  expect((await Effect.runPromise(store.list("sessions/"))).map((o) => o.key)).toEqual(["sessions/s2/original/b.mp4"]);
});

it("fails for a missing key, a key outside the store, and deleting everything", async () => {
  const { store, source } = setup();
  const failed = async (effect: Effect.Effect<unknown, unknown>) => (await Effect.runPromiseExit(effect))._tag === "Failure";
  expect(await failed(store.urlFor("sessions/none/original/x.mp4"))).toBe(true);
  expect(await failed(store.putFile("../outside.bin", source))).toBe(true);
  expect(await failed(store.deletePrefix(""))).toBe(true);
});
