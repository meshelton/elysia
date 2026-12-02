//! The whole path for a recording on disk: decode, read, judge.

use crate::data::Data;
use crate::decode::{audio_fingerprint, Picture, Span, VideoFrames};
use crate::image::{Frame, FRAME_H, FRAME_W};
use crate::machine::{Machine, Observation, Settings};
use crate::reader::{FrameReading, Reader};
use crate::sound::{self, SoundHit};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Instant;

/// One line of a readings file: everything the machine is fed.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Line {
    Sound(SoundHit),
    Frame(FrameReading),
}

pub struct Options {
    pub span: Span,
    /// Frames looked at per second.
    pub fps: f64,
    pub picture: Picture,
    pub use_sound: bool,
    pub use_picture: bool,
    /// The game's sound, when it is not in the recording itself (the relay
    /// records a feed's picture and sound as two files). A path or a link.
    pub sound: Option<PathBuf>,
    /// Where that file's time zero sits on the recording's timeline, in
    /// seconds (the sound track's start minus the picture's).
    pub sound_offset: f64,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            span: Span { from: 0.0, to: None, threads: 2, time_offset: 0.0 },
            fps: 5.0,
            picture: None,
            use_sound: true,
            use_picture: true,
            sound: None,
            sound_offset: 0.0,
        }
    }
}

/// Read a readings file written by `smash-detect --readings`.
pub fn load_readings(path: &Path) -> Result<Vec<Line>, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    text.lines().map(|l| serde_json::from_str::<Line>(l).map_err(|e| format!("{}: {e}", path.display()))).collect()
}

/// Decode a recording and take every reading. Progress goes to stderr.
pub fn read_recording(recording: &Path, data: Data, opt: &Options) -> Result<Vec<Line>, String> {
    let mut lines: Vec<Line> = Vec::new();
    if opt.use_sound {
        let started = Instant::now();
        // A sound file of its own is read from the moment that lines up
        // with the picture's `from`; before its start there is nothing.
        let (source, span, first_row_at) = match &opt.sound {
            Some(file) => {
                let from = (opt.span.from - opt.sound_offset).max(0.0);
                let to = opt.span.to.map(|to| (to - opt.sound_offset).max(0.0));
                (file.as_path(), Span { from, to, ..opt.span.clone() }, from + opt.sound_offset + opt.span.time_offset)
            }
            None => (recording, opt.span.clone(), opt.span.from + opt.span.time_offset),
        };
        let rows = audio_fingerprint(source, &span)?;
        for t in [&data.countdown, &data.game].into_iter().flatten() {
            lines.extend(sound::find_hits(&rows, first_row_at, t).into_iter().map(Line::Sound));
        }
        eprintln!(
            "sound: {:.0} s read, {} hits, took {:.1} s",
            rows.len() as f32 / sound::ROWS_PER_SECOND,
            lines.len(),
            started.elapsed().as_secs_f32()
        );
    }
    if opt.use_picture {
        let started = Instant::now();
        let mut frames = VideoFrames::open(recording, &opt.span, opt.fps, opt.picture)?;
        let mut reader = Reader::for_rate(data, opt.fps);
        let mut count = 0u64;
        while let Some((at, buf)) = frames.next() {
            lines.push(Line::Frame(reader.read(at, &Frame::new(FRAME_W, FRAME_H, buf))));
            count += 1;
        }
        eprintln!("picture: {count} frames at {} per second, took {:.1} s", opt.fps, started.elapsed().as_secs_f32());
    }
    Ok(lines)
}

/// The rate a file of readings was taken at: the commonest gap between
/// frames. Five a second when there are too few frames to tell.
pub fn rate_of(lines: &[Line]) -> f64 {
    let times: Vec<f64> = lines.iter().filter_map(|l| if let Line::Frame(f) = l { Some(f.at) } else { None }).collect();
    let mut gaps: Vec<f64> = times.windows(2).map(|w| w[1] - w[0]).filter(|g| *g > 0.0).collect();
    if gaps.len() < 3 {
        return 5.0;
    }
    gaps.sort_by(|a, b| a.partial_cmp(b).unwrap());
    (1.0 / gaps[gaps.len() / 2] * 100.0).round() / 100.0
}

/// Run the machine over readings taken at five frames a second.
pub fn observe(lines: &[Line]) -> Vec<Observation> {
    observe_with(lines, Settings::default())
}

/// Run the machine over readings. Sound hits are handed over just before the
/// first frame at or after their time, as a live matcher would deliver them
/// (a little late). The result is in time order.
pub fn observe_with(lines: &[Line], settings: Settings) -> Vec<Observation> {
    let mut sounds: Vec<SoundHit> = Vec::new();
    let mut frames: Vec<FrameReading> = Vec::new();
    for line in lines {
        match line {
            Line::Sound(h) => sounds.push(h.clone()),
            Line::Frame(f) => frames.push(f.clone()),
        }
    }
    sounds.sort_by(|a, b| a.at.partial_cmp(&b.at).unwrap());
    if frames.is_empty() {
        // Sound only: the machine still wants the clock to tick. Give it an
        // empty frame every second.
        let (first, last) = (sounds.first().map_or(0.0, |h| h.at), sounds.last().map_or(0.0, |h| h.at));
        let mut at = first.floor();
        while at <= last + 5.0 {
            frames.push(FrameReading { at, hud: None, game_splash: 0.0, go_splash: 0.0, lobby: 0.0, results: None });
            at += 1.0;
        }
    }
    let mut machine = Machine::new(settings);
    let mut out = Vec::new();
    let mut next = 0;
    for f in &frames {
        while next < sounds.len() && sounds[next].at <= f.at {
            machine.push_sound(sounds[next].clone());
            next += 1;
        }
        out.extend(machine.push_frame(f));
    }
    for hit in &sounds[next..] {
        machine.push_sound(hit.clone());
    }
    out.extend(machine.finish());
    out.sort_by(|a, b| a.at.partial_cmp(&b.at).unwrap());
    out
}
