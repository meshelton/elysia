/**
 * Loads the Rust vision library (crates/vision), built as a Node addon.
 *
 * The addon is not built by `pnpm install`. Build it with
 * `pnpm --filter @smash-clips/vision build:native` (needs Rust). Until then
 * `loadAddon` throws `VisionAddonMissing`, and everything else in the
 * workspace keeps working.
 *
 * The functions below are the addon's whole surface, one for one with
 * `crates/vision/src/node.rs`. Every one returns a promise and does its work
 * on a Rust thread.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** An opaque handle to one feed's detector, owned by the addon. */
export type NativeFeed = { readonly __nativeFeed: unique symbol };

export type FaultKind = "abort" | "segfault" | "panic" | "hang";

export interface NativeAddon {
  /** `wants` is JSON: what media the detector asked for. */
  detectorCreate(moduleId: string, optionsJson: string, maxQueued: number): Promise<{ feed: NativeFeed; wants: string }>;
  /** Resolves to a JSON array of observations. */
  detectorPushVideo(
    feed: NativeFeed,
    data: Uint8Array,
    width: number,
    height: number,
    format: string,
    at: number,
    borrow: boolean,
  ): Promise<string>;
  /** `data` is the bytes of 16-bit mono samples. Resolves to a JSON array of observations. */
  detectorPushAudio(feed: NativeFeed, data: Uint8Array, sampleRate: number, at: number): Promise<string>;
  /** Resolves to a JSON array of the detector's last observations. */
  detectorClose(feed: NativeFeed): Promise<string>;
  detectorIds(): Promise<string[]>;
  /** Fails on purpose. Only with `SC_VISION_ALLOW_FAULTS=1` in the environment. */
  fault(kind: FaultKind): Promise<never>;
}

export const BUILD_COMMAND = "pnpm --filter @smash-clips/vision build:native";

export class VisionAddonMissing extends Error {
  readonly path: string;
  constructor(path: string, cause?: unknown) {
    super(
      cause === undefined
        ? `The vision addon has not been built (looked for ${path}). Build it with: ${BUILD_COMMAND}`
        : `The vision addon at ${path} could not be loaded: ${cause instanceof Error ? cause.message : String(cause)}. Rebuild it with: ${BUILD_COMMAND}`,
      { cause },
    );
    this.name = "VisionAddonMissing";
    this.path = path;
  }
}

/** Where the addon is expected. `SC_VISION_ADDON` names another file. */
export const addonPath = (): string =>
  process.env.SC_VISION_ADDON ??
  join(dirname(fileURLToPath(import.meta.url)), "..", "native", `sc-vision.${process.platform}-${process.arch}.node`);

/** True when the addon file exists. Tests use this to skip, not to fail. */
export const addonBuilt = (): boolean => existsSync(addonPath());

let loaded: NativeAddon | undefined;

/** The addon, loaded once per process. Throws `VisionAddonMissing`. */
export const loadAddon = (): NativeAddon => {
  if (loaded) return loaded;
  const path = addonPath();
  if (!existsSync(path)) throw new VisionAddonMissing(path);
  try {
    // A native addon can only be loaded with require().
    loaded = createRequire(import.meta.url)(path) as NativeAddon;
  } catch (cause) {
    throw new VisionAddonMissing(path, cause);
  }
  return loaded;
};
