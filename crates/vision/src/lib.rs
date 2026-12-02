//! The vision library: detectors that turn a feed's picture and sound into
//! observations.
//!
//! One interface for every game (DESIGN.md, "Game modules", "Rust side"):
//! media from one feed goes in, observations come out. A game module that
//! needs vision adds a detector to the registry under its module id; a module
//! with no vision ships no Rust.
//!
//! - [`detector`]: the `Detector` trait, what a detector can ask for (`Wants`),
//!   `Frame`, `Audio` and `Observation`.
//! - [`registry`]: detectors by module id.
//! - [`test_pattern`]: the game-agnostic `test-pattern` detector, which reads
//!   a marker burned into generated video and hears a tone in generated
//!   sound. It exercises the whole path without any game.
//! - [`runner`]: one thread per feed, so detector work never runs on the
//!   caller's thread, with a bounded queue and panic containment.
//! - [`fault`]: deliberate native crashes, for the crash-isolation tests.
//! - `node`: the Neon binding. Every export returns a promise.
//!
//! Nothing here knows about Smash or any other game.

pub mod detector;
pub mod fault;
mod node;
pub mod registry;
pub mod runner;
pub mod test_pattern;

pub use detector::{
    Audio, AudioWants, Detector, DetectorError, Frame, Observation, PixelFormat, Region, VideoWants, Wants,
};
pub use registry::Registry;
pub use runner::{AudioJob, FeedRunner, FrameJob, Pixels, RunnerError};
