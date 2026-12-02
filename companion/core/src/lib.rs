//! The capture companion's logic, with no window attached.
//!
//! A `smashclips://feed?site=…&code=…` link comes in. The companion trades the
//! code in at the site, finds OBS, gives it a profile and scene collection of
//! its own, starts it, and drives it over OBS's WebSocket API until the feed
//! is on air. The contract with the site is `packages/core/src/companion.ts`.
//!
//! Where to look:
//!
//! - [`link`]: reading the link, and which sites are allowed at all.
//! - [`site`]: the three calls to the site.
//! - [`approvals`]: the sites this person has said yes to.
//! - [`system`]: the one interface to the operating system, so everything
//!   else can be tested on any machine.
//! - [`obs`]: finding OBS, its files, starting it, and talking to it.
//! - [`sound`]: the game's sound on Linux, where OBS cannot pick out one
//!   application by itself.
//! - [`feed`]: the state machine from "link opened" to "live" to "stopped".
//! - [`testkit`]: a fake site and a fake OBS, for tests and the Docker run.

pub mod approvals;
pub mod feed;
pub mod link;
pub mod obs;
pub mod secret;
pub mod site;
pub mod sound;
pub mod system;
pub mod testkit;

/// The name of the OBS profile, scene collection and scene the companion owns.
/// Nothing else in the person's OBS is read as theirs to change.
pub const OBS_NAME: &str = "Smash Clips";
