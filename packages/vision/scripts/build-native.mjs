// Builds the Rust vision library (crates/vision) and puts the Node addon where
// packages/vision/src/native.ts looks for it:
//
//   packages/vision/native/sc-vision.<platform>-<arch>.node
//
// Run it with `pnpm --filter @smash-clips/vision build:native`. It is a script
// on purpose, not an install hook: `pnpm install` and `pnpm check` must keep
// working on a machine without Rust (D35).
//
// A Neon addon is the crate's shared library (crate-type cdylib) under a name
// ending in `.node`, loaded with require(). https://neon-rs.dev/docs/hello-world
// describes the same two outputs for a generated project: `target/` and
// `index.node`, "the compiled Neon module". Neon's own tooling for the copy
// (@neon-rs/cli) is for publishing prebuilt packages to npm, which this
// private workspace does not do, so the copy is done here. Neon looks up
// Node's symbols when the addon is loaded (its `libloading` dependency), so
// the build needs no Node headers; proven by building in a plain Rust image
// (packages/vision/Dockerfile).
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const crate = join(here, "..", "..", "..", "crates", "vision");
const outDir = join(here, "..", "native");

const library = { linux: "libsc_vision.so", darwin: "libsc_vision.dylib", win32: "sc_vision.dll" }[process.platform];
if (!library) {
  console.error(`build-native: no library name known for platform ${process.platform}`);
  process.exit(1);
}

// --locked: build exactly what Cargo.lock says, as --frozen-lockfile does for pnpm.
const cargo = spawnSync("cargo", ["build", "--release", "--locked"], { cwd: crate, stdio: "inherit" });
if (cargo.error) {
  console.error(`build-native: could not run cargo (${cargo.error.message}). Install Rust 1.94 or newer: https://rustup.rs`);
  process.exit(1);
}
if (cargo.status !== 0) process.exit(cargo.status ?? 1);

// CARGO_TARGET_DIR moves cargo's output; follow it.
const targetDir = process.env.CARGO_TARGET_DIR ?? join(crate, "target");
const built = join(targetDir, "release", library);
const addon = join(outDir, `sc-vision.${process.platform}-${process.arch}.node`);
mkdirSync(outDir, { recursive: true });
copyFileSync(built, addon);
console.log(`build-native: ${addon} (${(statSync(addon).size / 1e6).toFixed(1)} MB)`);
