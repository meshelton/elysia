//! The whole night of 2026-11-30 against what is known of it. The footage is
//! not in the repository; point `SMASH_FOOTAGE` at the directory that holds
//! `game-preview.mp4` and `session.json` to run this (it takes four to six
//! minutes):
//!
//!   SMASH_FOOTAGE=~/.local/share/smash-clips-footage/2026-11-30-3s cargo test --release --test night -- --nocapture
//!
//! The same comparison, with the full report, is `smash-eval <dir>`.

use smash_detect::data::{self, Data};
use smash_detect::eval;
use smash_detect::pipeline::{observe, read_recording, Options};
use std::path::{Path, PathBuf};

#[test]
fn the_night_of_2026_11_30() {
    let Some(dir) = std::env::var_os("SMASH_FOOTAGE").map(PathBuf::from) else {
        eprintln!("skipped: set SMASH_FOOTAGE to the footage directory to run the whole-night check");
        return;
    };
    if !dir.join("game-preview.mp4").exists() {
        eprintln!("skipped: no game-preview.mp4 in {}", dir.display());
        return;
    }
    let read = |p: &Path| -> serde_json::Value { serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap() };
    let session = read(&dir.join("session.json"));
    let eyes = read(&Path::new(env!("CARGO_MANIFEST_DIR")).join("eval/2026-11-30.eyes.json"));
    let lines = read_recording(&dir.join("game-preview.mp4"), Data::load(&data::default_dir()).unwrap(), &Options::default()).unwrap();
    let (text, sum) = eval::report(&observe(&lines), &session, &eyes);
    println!("{text}");
    // What was measured when this was written; a change that loses any of it
    // should be looked at.
    assert_eq!((sum.found, sum.extra), (30, 0), "games found / extra");
    assert_eq!(sum.names_right, sum.names_total, "names of the labelled games");
    assert_eq!(sum.characters_right, sum.characters_total, "characters of the labelled games");
    assert_eq!(sum.winners_right, sum.winners_total, "winners of the labelled games");
}
