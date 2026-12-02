//! Reads a recording of a Super Smash Bros. Ultimate screen and reports what
//! happened in it.
//!
//! * `image`, `layout`, `hud`, `reader`: one frame in, readings out.
//! * `percent`: the damage number of a meter.
//! * `sound`: game sound in, countdown and "GAME!" hits out.
//! * `machine`: readings and hits in, observations out (see OBSERVATIONS.md).
//! * `decode`, `pipeline`: ffmpeg pipes, and the whole path for a file.
//! * `live`: the same readers and machine on a feed as it is decoded by
//!   something else, over a pipe.
//! * `data`, `tools`: the reference pictures and sounds, and the tools that
//!   build them from footage.
//! * `eval`, `compare`: measuring: a night against what is known of it, and
//!   the same footage at two qualities against each other.

pub mod args;
pub mod compare;
pub mod data;
pub mod decode;
pub mod eval;
pub mod hud;
pub mod image;
pub mod layout;
pub mod live;
pub mod machine;
pub mod percent;
pub mod pipeline;
pub mod reader;
pub mod sound;
pub mod tools;
