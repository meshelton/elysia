//! The readers against small pieces of real frames (night of 2026-11-30),
//! with the reference data in `data/`. Needs no footage.
//!
//! Each fixture is a crop of one frame; its file name says where it sat in
//! the 1280x720 frame (`<name>~<x>,<y>.png`). The rest of the frame is black.
//! These frames come from games the templates were cut from, so this shows
//! the code and data fit together, not how well they generalise (for that
//! see `smash-eval` and docs/spikes/smash-detector.md).

use smash_detect::data::{self, Data};
use smash_detect::image::{read_png, Frame, FRAME_H, FRAME_W};
use smash_detect::reader::{FrameReading, Reader};
use std::path::Path;

fn frame_from(fixture: &str) -> Vec<u8> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(fixture);
    let img = read_png(&path).unwrap();
    let place = fixture.trim_end_matches(".png").split('~').nth(1).unwrap();
    let mut xy = place.split(',').map(|n| n.parse::<usize>().unwrap());
    let (x0, y0) = (xy.next().unwrap(), xy.next().unwrap());
    let mut buf = vec![0u8; FRAME_W * FRAME_H * 3];
    for y in 0..img.h {
        for x in 0..img.w {
            let i = ((y0 + y) * FRAME_W + x0 + x) * 3;
            buf[i..i + 3].copy_from_slice(&img.px[(y * img.w + x) * 4..(y * img.w + x) * 4 + 3]);
        }
    }
    buf
}

/// Read one frame. (Stock counts are not checked here: an icon's look is
/// learned from the moving first seconds of a game, which one still frame
/// cannot give. `reader.rs` has its own test for the counting.)
fn read(fixture: &str) -> FrameReading {
    let buf = frame_from(fixture);
    let mut reader = Reader::new(Data::load(&data::default_dir()).unwrap());
    reader.read(0.0, &Frame::new(FRAME_W, FRAME_H, &buf))
}

/// (name, character, damage number) of every meter.
fn meters(r: &FrameReading) -> Vec<(String, String, Option<u16>)> {
    r.hud
        .as_ref()
        .expect("no HUD read")
        .slots
        .iter()
        .map(|s| {
            (
                s.name.as_ref().map_or("-".into(), |g| g.label.clone()),
                s.character.as_ref().map_or("-".into(), |g| g.label.clone()),
                s.percent.as_ref().map(|p| p.value),
            )
        })
        .collect()
}

fn meter(name: &str, character: &str, percent: u16) -> (String, String, Option<u16>) {
    (name.into(), character.into(), Some(percent))
}

#[test]
fn a_two_player_hud_is_read() {
    let r = read("hud-two~250,580.png");
    assert_eq!(meters(&r), [meter("pprct.", "mr-game-and-watch", 6), meter("szunami", "little-mac", 148)]);
    assert!(r.results.is_none());
}

#[test]
fn a_three_player_hud_is_read() {
    let r = read("hud-three~100,580.png");
    assert_eq!(
        meters(&r),
        [meter("shelly", "incineroar", 124), meter("szunami", "king-k-rool", 213), meter("pprct.", "donkey-kong", 16)]
    );
    let hud = r.hud.unwrap();
    let colours: Vec<String> = hud.slots.iter().map(|s| format!("{:?}", s.colour.unwrap())).collect();
    assert_eq!(colours, ["Red", "Blue", "Green"]);
}

#[test]
fn results_placements_are_read() {
    let two = read("results-two~430,10.png").results.expect("no results read");
    assert_eq!((two.players, two.places), (2, vec![1, 2]));
    let three = read("results-three~280,10.png").results.expect("no results read");
    assert_eq!((three.players, three.places), (3, vec![2, 1, 3]));
}

#[test]
fn a_black_frame_reads_as_nothing() {
    let buf = vec![0u8; FRAME_W * FRAME_H * 3];
    let mut reader = Reader::new(Data::load(&data::default_dir()).unwrap());
    let r = reader.read(0.0, &Frame::new(FRAME_W, FRAME_H, &buf));
    assert!(r.hud.is_none() && r.results.is_none());
    assert!(r.game_splash < 0.3 && r.go_splash < 0.3 && r.lobby < 0.3);
}
