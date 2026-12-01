/**
 * Keeps memory the MicroVM already holds in use, so ffmpeg starts fast.
 *
 * Measured in the proof (docs/spikes/microvm-renderer.md): a MicroVM is given
 * its memory as it is first touched, and takes back what the guest frees
 * within seconds. A new ffmpeg process touching about 450 MB spent around 10
 * seconds in the kernel before its first frame, every time. Memory taken from
 * the page cache does not pay this. So a filler file is written once and kept
 * in the page cache, and read again after each render to take back what ffmpeg
 * freed.
 *
 * This works around behaviour of a preview product. It is off unless asked
 * for, and anywhere else it only costs disk space.
 */
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";

export interface WarmFile {
  readonly path: string;
  readonly megabytes: number;
}

const MB = 1024 * 1024;

/** Reads the file through, which puts it in the page cache. */
export const rewarm = async (path: string): Promise<void> => {
  for await (const _ of createReadStream(path, { highWaterMark: 4 * MB })) {
    // Only the read matters.
  }
};

/** Makes the filler file the wanted size and reads it in. */
export const prepareWarmFile = async (warm: WarmFile): Promise<void> => {
  const size = warm.megabytes * MB;
  const existing = await stat(warm.path).then((s) => s.size, () => -1);
  if (existing !== size) {
    const file = await open(warm.path, "w");
    try {
      // Written out rather than left sparse: holes are not kept in the page cache.
      const block = Buffer.alloc(4 * MB);
      for (let written = 0; written < size; written += block.length) {
        await file.write(block, 0, Math.min(block.length, size - written));
      }
    } finally {
      await file.close();
    }
  }
  await rewarm(warm.path);
};
