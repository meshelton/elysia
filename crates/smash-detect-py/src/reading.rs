//! What the Python functions do, in plain Rust (no Python types here, so
//! `cargo test` covers it).
//!
//! `observations` reads part of a recording and returns smash-detect's own
//! observations. `read_games` takes games somebody else found (start and end
//! times) and says, per game, who played which character, the mode and the
//! placements. Its output is this crate's own and documented in README.md;
//! it does not change when smash-detect's observation names do.

use crate::characters;
use crate::refdata;
use serde_json::{json, Value};
use smash_detect::data::Data;
use smash_detect::decode::{audio_fingerprint, Picture, Span, VideoFrames};
use smash_detect::eval::{self, DetectedGame};
use smash_detect::image::{Frame, FRAME_H, FRAME_W};
use smash_detect::machine::Observation;
use smash_detect::pipeline::{observe, Line};
use smash_detect::reader::Reader;
use smash_detect::sound;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Frames looked at per second: what the detector was measured at.
const FPS: f64 = 5.0;

/// How a recording is read.
#[derive(Clone, Debug)]
pub struct Options {
    /// A folder of the caller's own reference pictures, added to the built-in
    /// ones (see `refdata::load`).
    pub extra_data: Option<PathBuf>,
    /// Only look for these nicknames (`None`: every nickname on file).
    pub known_names: Option<Vec<String>>,
    /// Where the game's picture is in the recording's frame, if it is not
    /// framed like the footage the detector was built from.
    pub picture: Picture,
    /// ffmpeg decoding threads.
    pub threads: usize,
    /// Listen for the countdown and "GAME!" as well as looking.
    pub use_sound: bool,
}

impl Default for Options {
    fn default() -> Self {
        Options { extra_data: None, known_names: None, picture: None, threads: 2, use_sound: true }
    }
}

/// Called now and then with the seconds of the recording read so far and
/// how many there are to read (`None` when reading to the end of a
/// recording of unknown length). Returning `false` stops the reading with
/// the error `CANCELLED`.
pub type Progress<'a> = &'a mut dyn FnMut(f64, Option<f64>) -> bool;

pub const CANCELLED: &str = "cancelled";

/// A clear error when ffmpeg is not there, before anything else is tried.
pub fn check_ffmpeg() -> Result<(), String> {
    let found = Command::new("ffmpeg")
        .arg("-version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok();
    if found {
        Ok(())
    } else {
        Err("ffmpeg was not found. smash_detect needs ffmpeg on the PATH to decode recordings \
             (Windows: winget install Gyan.FFmpeg, then open a new terminal; Mac: brew install ffmpeg; \
             Linux: your package manager)."
            .into())
    }
}

fn load_data(opt: &Options) -> Result<Data, String> {
    let mut data = refdata::load(opt.extra_data.as_deref())?;
    if let Some(names) = &opt.known_names {
        data.keep_names(names);
    }
    Ok(data)
}

/// Read one stretch of a recording: every sound hit and frame reading.
/// `done` is the seconds already read before this stretch (for progress).
fn read_span(
    recording: &Path,
    data: Data,
    span: &Span,
    opt: &Options,
    done: f64,
    total: Option<f64>,
    progress: Progress,
) -> Result<Vec<Line>, String> {
    let mut lines = Vec::new();
    if opt.use_sound {
        // A recording without sound is read by picture alone (ffmpeg says
        // why on stderr).
        if let Ok(rows) = audio_fingerprint(recording, span) {
            for t in [&data.countdown, &data.game].into_iter().flatten() {
                lines.extend(sound::find_hits(&rows, span.from, t).into_iter().map(Line::Sound));
            }
        }
    }
    let mut frames = VideoFrames::open(recording, span, FPS, opt.picture)?;
    let mut reader = Reader::new(data);
    let mut last_report = span.from;
    while let Some((at, buf)) = frames.next() {
        lines.push(Line::Frame(reader.read(at, &Frame::new(FRAME_W, FRAME_H, buf))));
        if at - last_report >= 30.0 {
            last_report = at;
            if !progress(done + at - span.from, total) {
                return Err(CANCELLED.into());
            }
        }
    }
    Ok(lines)
}

/// smash-detect's observations for `from..to` seconds of a recording (`to`
/// `None`: to the end), in time order.
pub fn observations(recording: &Path, from: f64, to: Option<f64>, opt: &Options, progress: Progress) -> Result<Vec<Observation>, String> {
    check_ffmpeg()?;
    if !recording.is_file() {
        return Err(format!("{}: no such file", recording.display()));
    }
    let span = Span { from: from.max(0.0), to, threads: opt.threads, time_offset: 0.0 };
    let total = to.map(|t| (t - span.from).max(0.0));
    let lines = read_span(recording, load_data(opt)?, &span, opt, 0.0, total, progress)?;
    if let Some(total) = total {
        progress(total, Some(total));
    }
    Ok(observe(&lines))
}

/// A game somebody else found: its start and end in seconds, either of them
/// possibly unknown.
#[derive(Clone, Copy, Debug)]
pub struct Wanted {
    pub start: Option<f64>,
    pub end: Option<f64>,
}

/// The longest a game is assumed to last when only one end of it is known.
const LONGEST_GAME: f64 = 480.0;
/// Read this much before a game's start (the HUD is up a few seconds before
/// "GO!") and after its end (the results screen comes up to a minute after
/// "GAME!").
const LEAD: f64 = 20.0;
const TAIL: f64 = 75.0;
/// Stretches closer together than this are read in one go.
const JOIN_GAP: f64 = 30.0;

impl Wanted {
    /// (start, end), with a missing one put `LONGEST_GAME` from the other.
    /// `None` when neither is known.
    fn interval(&self) -> Option<(f64, f64)> {
        match (self.start, self.end) {
            (Some(s), Some(e)) => Some((s, e.max(s))),
            (Some(s), None) => Some((s, s + LONGEST_GAME)),
            (None, Some(e)) => Some(((e - LONGEST_GAME).max(0.0), e)),
            (None, None) => None,
        }
    }
}

/// The stretches of the recording to read for these games: each game with a
/// margin on both sides, joined where they meet.
fn spans(wanted: &[Wanted]) -> Vec<(f64, f64)> {
    let mut windows: Vec<(f64, f64)> =
        wanted.iter().filter_map(|w| w.interval()).map(|(s, e)| ((s - LEAD).max(0.0), e + TAIL)).collect();
    windows.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap());
    let mut out: Vec<(f64, f64)> = Vec::new();
    for (s, e) in windows {
        match out.last_mut() {
            Some(last) if s <= last.1 + JOIN_GAP => last.1 = last.1.max(e),
            _ => out.push((s, e)),
        }
    }
    out
}

/// When a detected game was on screen: from its HUD (or "GO!") to its
/// "GAME!" (or a second later, when no "GAME!" was seen).
fn detected_interval(d: &DetectedGame) -> Option<(f64, f64)> {
    let start = d.hud_since.or(d.go)?;
    Some((start, d.set.unwrap_or(start).max(start + 1.0)))
}

/// Pair every wanted game with the detected game it overlaps most (each
/// detected game used once, the biggest overlaps first).
fn pair(wanted: &[Wanted], detected: &[DetectedGame]) -> Vec<Option<usize>> {
    let mut overlaps: Vec<(f64, usize, usize)> = Vec::new();
    for (i, w) in wanted.iter().enumerate() {
        let Some((s, e)) = w.interval() else { continue };
        for (j, d) in detected.iter().enumerate() {
            let Some((ds, de)) = detected_interval(d) else { continue };
            let overlap = de.min(e + 5.0) - ds.max(s - 5.0);
            if overlap > 0.0 {
                overlaps.push((overlap, i, j));
            }
        }
    }
    overlaps.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());
    let mut out = vec![None; wanted.len()];
    let mut used = vec![false; detected.len()];
    for (_, i, j) in overlaps {
        if out[i].is_none() && !used[j] {
            out[i] = Some(j);
            used[j] = true;
        }
    }
    out
}

/// A label, or `None` for smash-detect's "unknown".
fn known(label: &Value) -> Option<&str> {
    label.as_str().filter(|l| !l.is_empty() && *l != "unknown")
}

fn round2(v: Option<f64>) -> Value {
    v.map_or(Value::Null, |v| json!((v * 100.0).round() / 100.0))
}

/// The mode from the damage meters, as the README promises: two meters are
/// `1v1`; any two sharing a colour are `teams`; otherwise `ffa`. smash-detect
/// no longer guesses the mode itself (the Smash module decides it the same way).
fn mode_of(colours: &[Option<&str>]) -> Option<&'static str> {
    match colours.len() {
        0 | 1 => None,
        2 => Some("1v1"),
        _ => {
            let known: Vec<&str> = colours.iter().flatten().copied().collect();
            let shared = known.iter().enumerate().any(|(i, c)| known[i + 1..].contains(c));
            Some(if shared { "teams" } else { "ffa" })
        }
    }
}

/// One game as the Python side sees it (see README.md).
fn game_value(w: &Wanted, d: Option<&DetectedGame>) -> Value {
    let Some(d) = d else {
        return json!({"start": w.start, "end": w.end, "found": false, "mode": null, "players": [],
                      "winner_port": null, "winner_from": null, "go_at": null, "game_at": null});
    };
    let empty = Vec::new();
    // smash-detect's `hud` lists one entry per damage meter (`meters`), with
    // camelCase confidences, and leaves out a label it could not read.
    let meters = d.hud.as_ref().and_then(|h| h["meters"].as_array()).unwrap_or(&empty);
    // Its `results` lists `players: [{port, place}]`.
    let place_of = |port: u64| -> Option<u64> {
        d.results.as_ref()?["players"]
            .as_array()?
            .iter()
            .find(|p| p["port"].as_u64() == Some(port))
            .and_then(|p| p["place"].as_u64())
    };
    let players: Vec<Value> = meters
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let port = p["port"].as_u64().unwrap_or(i as u64 + 1);
            let character_id = known(&p["character"]);
            json!({
                "port": port,
                "name": known(&p["name"]),
                "name_confidence": p["nameConfidence"].as_f64().unwrap_or(0.0),
                "character": character_id.and_then(characters::name_of),
                "character_id": character_id,
                "character_confidence": p["characterConfidence"].as_f64().unwrap_or(0.0),
                "colour": p["colour"].as_str(),
                "place": place_of(port),
            })
        })
        .collect();
    let colours: Vec<Option<&str>> = meters.iter().map(|m| m["colour"].as_str()).collect();
    let (winner_port, winner_from) = match (d.winner_port(), d.last_standing_port) {
        (Some(p), _) => (Some(p), Some("results")),
        (None, Some(p)) => (Some(p), Some("stocks")),
        (None, None) => (None, None),
    };
    json!({
        "start": w.start,
        "end": w.end,
        "found": true,
        "mode": mode_of(&colours),
        "players": players,
        "winner_port": winner_port,
        "winner_from": winner_from,
        "go_at": round2(d.go.or(d.hud_since)),
        "game_at": round2(d.set),
    })
}

/// Per wanted game, in the order given, what was read (see README.md).
pub fn read_games(recording: &Path, wanted: &[Wanted], opt: &Options, progress: Progress) -> Result<Vec<Value>, String> {
    check_ffmpeg()?;
    if !recording.is_file() {
        return Err(format!("{}: no such file", recording.display()));
    }
    let stretches = spans(wanted);
    if stretches.is_empty() {
        return Ok(wanted.iter().map(|w| game_value(w, None)).collect());
    }
    let total: f64 = stretches.iter().map(|(s, e)| e - s).sum();
    let mut detected: Vec<DetectedGame> = Vec::new();
    let mut done = 0.0;
    for (from, to) in &stretches {
        let span = Span { from: *from, to: Some(*to), threads: opt.threads, time_offset: 0.0 };
        let lines = read_span(recording, load_data(opt)?, &span, opt, done, Some(total), progress)?;
        detected.extend(eval::games(&observe(&lines)));
        done += to - from;
    }
    progress(total, Some(total));
    let pairs = pair(wanted, &detected);
    Ok(wanted.iter().zip(&pairs).map(|(w, p)| game_value(w, p.map(|j| &detected[j]))).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixture.mp4")
    }

    fn w(start: f64, end: f64) -> Wanted {
        Wanted { start: Some(start), end: Some(end) }
    }

    #[test]
    fn stretches_take_margins_and_join() {
        let got = spans(&[w(100.0, 200.0), w(250.0, 300.0), w(1000.0, 1100.0), Wanted { start: None, end: None }]);
        assert_eq!(got, [(80.0, 375.0), (980.0, 1175.0)]);
        assert_eq!(spans(&[Wanted { start: None, end: Some(100.0) }]), [(0.0, 175.0)]);
    }

    #[test]
    fn games_pair_by_overlap() {
        let d = |hud: f64, set: f64| DetectedGame { hud_since: Some(hud), set: Some(set), ..Default::default() };
        let detected = [d(96.0, 201.0), d(296.0, 401.0)];
        let got = pair(&[w(300.0, 400.0), w(100.0, 200.0), w(600.0, 700.0)], &detected);
        assert_eq!(got, [Some(1), Some(0), None]);
    }

    #[test]
    fn the_fixture_reads_as_two_games() {
        let mut calls = 0;
        let games = read_games(&fixture(), &[w(0.0, 12.0), w(26.0, 38.0), w(60.0, 70.0)], &Options::default(), &mut |_, _| {
            calls += 1;
            true
        })
            .unwrap();
        assert!(calls >= 1);
        let summary: Vec<(bool, Value, Vec<(Value, Value, Value)>, Value)> = games
            .iter()
            .map(|g| {
                let players = g["players"].as_array().unwrap();
                (
                    g["found"].as_bool().unwrap(),
                    g["mode"].clone(),
                    players.iter().map(|p| (p["name"].clone(), p["character"].clone(), p["place"].clone())).collect(),
                    g["winner_port"].clone(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            [
                (
                    true,
                    json!("1v1"),
                    vec![(json!("pprct."), json!("Mr. Game & Watch"), json!(1)), (json!("szunami"), json!("Little Mac"), json!(2))],
                    json!(1)
                ),
                (
                    true,
                    json!("ffa"),
                    vec![
                        (json!("shelly"), json!("Incineroar"), json!(2)),
                        (json!("szunami"), json!("King K. Rool"), json!(1)),
                        (json!("pprct."), json!("Donkey Kong"), json!(3))
                    ],
                    json!(2)
                ),
                (false, Value::Null, vec![], Value::Null),
            ]
        );
        assert_eq!(games[1]["winner_from"], "results");
    }

    #[test]
    fn observations_of_the_fixture() {
        let found = observations(&fixture(), 0.0, Some(25.0), &Options::default(), &mut |_, _| true).unwrap();
        assert!(found.iter().any(|o| o.at >= 12.0 && o.at < 25.0 && o.kind == "results"
            && o.data["players"].as_array().is_some_and(|p| p.iter().any(|p| p["port"] == 1 && p["place"] == 1))));
        assert!(found.iter().all(|o| o.at < 25.0));
    }

    #[test]
    fn no_games_reads_nothing() {
        let mut calls = 0;
        let got = read_games(&fixture(), &[Wanted { start: None, end: None }], &Options::default(), &mut |_, _| {
            calls += 1;
            true
        })
        .unwrap();
        assert_eq!((got.len(), got[0]["found"].as_bool(), calls), (1, Some(false), 0));
        assert!(read_games(&fixture(), &[], &Options::default(), &mut |_, _| true).unwrap().is_empty());
    }

    #[test]
    fn a_missing_file_is_a_clear_error() {
        let err = read_games(Path::new("no-such-recording.mkv"), &[w(0.0, 1.0)], &Options::default(), &mut |_, _| true).unwrap_err();
        assert!(err.contains("no such file"), "{err}");
    }
}
