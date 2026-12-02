//! The `test-pattern` detector: a real detector for generated media, so the
//! whole path (picture and sound in, observations out, across Node, ffmpeg
//! and process boundaries) can be tested exactly without any game footage.
//!
//! **Video.** It divides every frame into a grid of 32 by 18 cells, takes the
//! mean brightness of each cell (so it reads every pixel, as a real detector
//! would), and reports three things:
//!
//! - `marker { value }`: the frame carries the burned-in marker and its value
//!   is new. The marker is the first twelve cells of the top row:
//!   white, black, eight bits (most significant first, white = 1), black,
//!   white. Reported when the marker first appears and whenever its value
//!   changes.
//! - `flash {}`: at least 90% of the cells below the top row turned bright
//!   (mean of 230 or more). Reported once, when the flash starts.
//! - `scene-change { score }`: the cells below the top row differ from the
//!   previous frame by `sceneThreshold` or more on average (0 to 1, default
//!   0.25). A flash starting or ending is also a scene change.
//!
//! **Sound.** It cuts the sound into windows of a hundredth of a second and
//! measures how much of each window's energy is at one frequency (the
//! Goertzel algorithm, a one-frequency Fourier transform). A window counts as
//! tone when it is loud enough (RMS of 2% of full scale) and at least half
//! its energy is at that frequency.
//!
//! - `tone { hz }`: a tone started. `at` is the start of the first window
//!   that held it, so it is right to within a hundredth of a second.
//! - `tone-end { seconds }`: it stopped, after sounding for that long. A tone
//!   still sounding when the feed ends is reported by `finish`.
//!
//! Options (a JSON object; unknown keys are an error):
//!
//! - `video`: `false` for no video, or any of `{ fps, width, height, format,
//!   region }` to change what is asked for. The default is 4 frames a second,
//!   320 by 180, `gray8`, the whole picture.
//! - `audio`: `false` for no sound, or any of `{ sampleRate, toneHz }`. The
//!   default is 16000 samples a second and a 1000 Hz tone.
//! - `sceneThreshold`: number in (0, 1].
//! - `simulateWorkMs`: use this much CPU on every frame, standing in for a
//!   detector that does real work. For load and back-pressure tests.
//! - `fault`: `{ "kind": "abort" | "segfault" | "panic" | "hang", "atFrame": n }`
//!   fails on purpose at the n-th frame (counting from 0). Refused unless the
//!   process has `SC_VISION_ALLOW_FAULTS=1`. See `fault.rs`.
//!
//! `packages/vision/src/testMedia.ts` builds the ffmpeg filters that draw the
//! marker and play the tone; `render` and `tone` below make the same for the
//! Rust tests.

use crate::detector::{
    Audio, AudioWants, Detector, DetectorError, Frame, Observation, PixelFormat, Region, VideoWants, Wants,
};
use crate::fault::{self, Fault};
use serde_json::{json, Value};
use std::time::Duration;

pub const MODULE_ID: &str = "test-pattern";

pub const GRID_COLUMNS: usize = 32;
pub const GRID_ROWS: usize = 18;
/// White, black, eight bits, black, white.
pub const MARKER_CELLS: usize = 12;

const WHITE_AT_LEAST: u8 = 160;
const BLACK_AT_MOST: u8 = 96;
const BIT_THRESHOLD: u8 = 128;
const FLASH_LEVEL: u8 = 230;
const FLASH_SHARE: f64 = 0.9;
const DEFAULT_SCENE_THRESHOLD: f64 = 0.25;

const DEFAULT_VIDEO: VideoWants =
    VideoWants { fps: 4.0, width: 320, height: 180, format: PixelFormat::Gray8, region: None };
const DEFAULT_SAMPLE_RATE: u32 = 16_000;
const DEFAULT_TONE_HZ: f64 = 1000.0;
/// Windows per second of sound.
const WINDOWS_PER_SECOND: u32 = 100;
/// RMS, as a share of full scale, below which a window is silence.
const TONE_LOUDNESS: f64 = 0.02;
/// The share of a window's energy that must be at the tone's frequency.
const TONE_SHARE: f64 = 0.5;

pub fn create(options: &Value) -> Result<Box<dyn Detector>, DetectorError> {
    Ok(Box::new(TestPattern::from_options(options)?))
}

pub struct TestPattern {
    video: Option<VideoWants>,
    audio: Option<AudioWants>,
    tone_hz: f64,
    hearing: Hearing,
    scene_threshold: f64,
    simulate_work: Duration,
    fault: Option<(Fault, u64)>,
    frames: u64,
    previous: Option<Grid>,
    marker: Option<u8>,
    flashing: bool,
}

type Grid = [[u8; GRID_COLUMNS]; GRID_ROWS];

impl TestPattern {
    pub fn from_options(options: &Value) -> Result<TestPattern, DetectorError> {
        let map = options
            .as_object()
            .ok_or_else(|| DetectorError::new("detector options must be a JSON object"))?;
        let mut detector = TestPattern {
            video: Some(DEFAULT_VIDEO),
            audio: Some(AudioWants { sample_rate: DEFAULT_SAMPLE_RATE }),
            tone_hz: DEFAULT_TONE_HZ,
            hearing: Hearing::default(),
            scene_threshold: DEFAULT_SCENE_THRESHOLD,
            simulate_work: Duration::ZERO,
            fault: None,
            frames: 0,
            previous: None,
            marker: None,
            flashing: false,
        };
        for (key, value) in map {
            match key.as_str() {
                "video" => detector.video = video_option(value)?,
                "audio" => {
                    let (audio, tone_hz) = audio_option(value)?;
                    detector.audio = audio;
                    detector.tone_hz = tone_hz;
                }
                "sceneThreshold" => {
                    let threshold = value.as_f64().filter(|t| *t > 0.0 && *t <= 1.0).ok_or_else(|| {
                        DetectorError::new("test-pattern: sceneThreshold must be a number above 0 and at most 1")
                    })?;
                    detector.scene_threshold = threshold;
                }
                "simulateWorkMs" => {
                    let ms = value.as_f64().filter(|ms| *ms >= 0.0 && *ms <= 60_000.0).ok_or_else(|| {
                        DetectorError::new("test-pattern: simulateWorkMs must be a number from 0 to 60000")
                    })?;
                    detector.simulate_work = Duration::from_secs_f64(ms / 1000.0);
                }
                "fault" => {
                    let kind = value.get("kind").and_then(Value::as_str).and_then(Fault::parse);
                    let at_frame = value.get("atFrame").and_then(Value::as_u64);
                    let (Some(kind), Some(at_frame)) = (kind, at_frame) else {
                        return Err(DetectorError::new(
                            "test-pattern: fault must be { kind: abort | segfault | panic | hang, atFrame: n }",
                        ));
                    };
                    if !fault::allowed() {
                        return Err(DetectorError::new(format!(
                            "test-pattern: fault injection is off (start the process with {}=1)",
                            fault::ALLOW_ENV
                        )));
                    }
                    detector.fault = Some((kind, at_frame));
                }
                other => {
                    return Err(DetectorError::new(format!("test-pattern: unknown option \"{}\"", other)));
                }
            }
        }
        if detector.video.is_none() && detector.audio.is_none() {
            return Err(DetectorError::new("test-pattern: video and audio cannot both be off"));
        }
        Ok(detector)
    }
}

fn bad(option: &str, rule: &str) -> DetectorError {
    DetectorError::new(format!("test-pattern: {} {}", option, rule))
}

/// `false`, or an object that changes parts of the default.
fn video_option(value: &Value) -> Result<Option<VideoWants>, DetectorError> {
    if value == &Value::Bool(false) {
        return Ok(None);
    }
    let map = value.as_object().ok_or_else(|| bad("video", "must be false or an object"))?;
    let mut video = DEFAULT_VIDEO;
    for (key, value) in map {
        match key.as_str() {
            "fps" => {
                video.fps = value
                    .as_f64()
                    .filter(|fps| *fps > 0.0 && *fps <= 240.0)
                    .ok_or_else(|| bad("video.fps", "must be a number above 0 and at most 240"))?;
            }
            "width" | "height" => {
                let size = value
                    .as_u64()
                    .filter(|size| *size >= 1 && *size <= 16384)
                    .ok_or_else(|| bad(&format!("video.{}", key), "must be a whole number from 1 to 16384"))?;
                if key == "width" {
                    video.width = size as u32;
                } else {
                    video.height = size as u32;
                }
            }
            "format" => {
                video.format = value
                    .as_str()
                    .and_then(PixelFormat::parse)
                    .ok_or_else(|| bad("video.format", "must be gray8, rgb24 or rgba"))?;
            }
            "region" => {
                let part = |name: &str| value.get(name).and_then(Value::as_f64).filter(|n| (0.0..=1.0).contains(n));
                let (Some(x), Some(y), Some(width), Some(height)) = (part("x"), part("y"), part("width"), part("height"))
                else {
                    return Err(bad("video.region", "must be { x, y, width, height } as fractions from 0 to 1"));
                };
                if width <= 0.0 || height <= 0.0 || x + width > 1.0 + 1e-9 || y + height > 1.0 + 1e-9 {
                    return Err(bad("video.region", "must lie inside the picture and not be empty"));
                }
                video.region = Some(Region { x, y, width, height });
            }
            other => return Err(DetectorError::new(format!("test-pattern: unknown option \"video.{}\"", other))),
        }
    }
    Ok(Some(video))
}

fn audio_option(value: &Value) -> Result<(Option<AudioWants>, f64), DetectorError> {
    if value == &Value::Bool(false) {
        return Ok((None, DEFAULT_TONE_HZ));
    }
    let map = value.as_object().ok_or_else(|| bad("audio", "must be false or an object"))?;
    let mut sample_rate = DEFAULT_SAMPLE_RATE;
    let mut tone_hz = DEFAULT_TONE_HZ;
    for (key, value) in map {
        match key.as_str() {
            "sampleRate" => {
                sample_rate = value
                    .as_u64()
                    .filter(|rate| *rate >= 8000 && *rate <= 192_000 && *rate % u64::from(WINDOWS_PER_SECOND) == 0)
                    .ok_or_else(|| bad("audio.sampleRate", "must be a multiple of 100 from 8000 to 192000"))?
                    as u32;
            }
            "toneHz" => {
                tone_hz = value
                    .as_f64()
                    .filter(|hz| *hz >= 100.0)
                    .ok_or_else(|| bad("audio.toneHz", "must be a number of 100 or more"))?;
            }
            other => return Err(DetectorError::new(format!("test-pattern: unknown option \"audio.{}\"", other))),
        }
    }
    if tone_hz >= f64::from(sample_rate) / 2.0 {
        return Err(bad("audio.toneHz", "must be below half the sample rate"));
    }
    Ok((Some(AudioWants { sample_rate }), tone_hz))
}

/// What the detector remembers about the sound between calls.
#[derive(Default)]
struct Hearing {
    /// Samples that did not fill a window yet.
    pending: Vec<i16>,
    /// The time of the first sample since sound (re)started, and how many
    /// samples have been put into windows since. A window's time is worked
    /// out from these two, so rounding errors do not add up over an hour.
    origin: f64,
    windowed: u64,
    /// When the tone now sounding started.
    tone_since: Option<f64>,
}

impl Detector for TestPattern {
    fn wants(&self) -> Wants {
        Wants { video: self.video, audio: self.audio }
    }

    fn push_audio(&mut self, audio: &Audio<'_>) -> Result<Vec<Observation>, DetectorError> {
        let Some(wanted) = self.audio else {
            return Err(DetectorError::new("test-pattern: sound was pushed, but the audio option is off"));
        };
        if audio.sample_rate != wanted.sample_rate {
            return Err(DetectorError::new(format!(
                "test-pattern: sound at {} samples a second was pushed, but {} was asked for",
                audio.sample_rate, wanted.sample_rate
            )));
        }
        let rate = f64::from(wanted.sample_rate);
        let window = (wanted.sample_rate / WINDOWS_PER_SECOND) as usize;
        let hearing = &mut self.hearing;
        let mut observations = Vec::new();

        // Sound normally follows on from the last run. If this run starts
        // somewhere else (a gap in a live feed), start counting afresh there.
        let expected = hearing.origin + (hearing.windowed + hearing.pending.len() as u64) as f64 / rate;
        let first = hearing.windowed == 0 && hearing.pending.is_empty();
        if first || (audio.at - expected).abs() > 1.0 / f64::from(WINDOWS_PER_SECOND) {
            if let Some(since) = hearing.tone_since.take() {
                observations.push(tone_end(since, expected));
            }
            hearing.pending.clear();
            hearing.origin = audio.at;
            hearing.windowed = 0;
        }

        hearing.pending.extend_from_slice(audio.samples);
        let mut used = 0;
        while hearing.pending.len() - used >= window {
            let at = hearing.origin + hearing.windowed as f64 / rate;
            let sounding = is_tone(&hearing.pending[used..used + window], rate, self.tone_hz);
            match (sounding, hearing.tone_since) {
                (true, None) => {
                    hearing.tone_since = Some(at);
                    observations.push(Observation::new("tone", at, json!({ "hz": self.tone_hz })));
                }
                (false, Some(since)) => {
                    hearing.tone_since = None;
                    observations.push(tone_end(since, at));
                }
                _ => {}
            }
            used += window;
            hearing.windowed += window as u64;
        }
        hearing.pending.drain(..used);
        Ok(observations)
    }

    fn finish(&mut self) -> Result<Vec<Observation>, DetectorError> {
        let Some(wanted) = self.audio else { return Ok(Vec::new()) };
        let hearing = &mut self.hearing;
        let end = hearing.origin
            + (hearing.windowed + hearing.pending.len() as u64) as f64 / f64::from(wanted.sample_rate);
        Ok(hearing.tone_since.take().map(|since| tone_end(since, end)).into_iter().collect())
    }

    fn push_video(&mut self, frame: &Frame<'_>) -> Result<Vec<Observation>, DetectorError> {
        if (frame.width as usize) < GRID_COLUMNS || (frame.height as usize) < GRID_ROWS {
            return Err(DetectorError::new(format!(
                "test-pattern: a frame must be at least {}x{}, got {}x{}",
                GRID_COLUMNS, GRID_ROWS, frame.width, frame.height
            )));
        }
        let index = self.frames;
        self.frames += 1;
        if let Some((kind, at_frame)) = self.fault {
            if index == at_frame {
                fault::trigger(kind);
            }
        }
        if !self.simulate_work.is_zero() {
            fault::burn(self.simulate_work);
        }

        let grid = cell_means(frame);
        let mut observations = Vec::new();

        // The marker, when its guard cells are in place.
        let top = &grid[0];
        let present = top[0] >= WHITE_AT_LEAST
            && top[1] <= BLACK_AT_MOST
            && top[10] <= BLACK_AT_MOST
            && top[11] >= WHITE_AT_LEAST;
        if present {
            let mut value: u8 = 0;
            for bit in 0..8 {
                value = (value << 1) | u8::from(top[2 + bit] >= BIT_THRESHOLD);
            }
            if self.marker != Some(value) {
                self.marker = Some(value);
                observations.push(Observation::new("marker", frame.at, json!({ "value": value })));
            }
        } else {
            self.marker = None;
        }

        // A flash: nearly every cell below the marker row is bright.
        let body_cells = (GRID_ROWS - 1) * GRID_COLUMNS;
        let bright = grid[1..].iter().flatten().filter(|mean| **mean >= FLASH_LEVEL).count();
        let flashing = bright as f64 >= FLASH_SHARE * body_cells as f64;
        if flashing && !self.flashing {
            observations.push(Observation::new("flash", frame.at, json!({})));
        }
        self.flashing = flashing;

        // A scene change: the picture differs a lot from the frame before.
        if let Some(previous) = &self.previous {
            let difference: u32 = grid[1..]
                .iter()
                .flatten()
                .zip(previous[1..].iter().flatten())
                .map(|(now, before)| u32::from(now.abs_diff(*before)))
                .sum();
            let score = f64::from(difference) / (body_cells as f64 * 255.0);
            if score >= self.scene_threshold {
                let rounded = (score * 1000.0).round() / 1000.0;
                observations.push(Observation::new("scene-change", frame.at, json!({ "score": rounded })));
            }
        }
        self.previous = Some(grid);

        Ok(observations)
    }
}

fn tone_end(since: f64, at: f64) -> Observation {
    let seconds = ((at - since) * 1000.0).round() / 1000.0;
    Observation::new("tone-end", at, json!({ "seconds": seconds }))
}

/// Whether one window of sound is mostly a tone at `hz`.
///
/// The Goertzel algorithm gives the energy at one frequency without a full
/// Fourier transform. For a pure sine at `hz` filling the window, twice that
/// energy divided by (window length times total energy) is 1; for noise or
/// another frequency it is near 0.
fn is_tone(window: &[i16], sample_rate: f64, hz: f64) -> bool {
    let coefficient = 2.0 * (2.0 * std::f64::consts::PI * hz / sample_rate).cos();
    let (mut s1, mut s2, mut energy) = (0.0f64, 0.0f64, 0.0f64);
    for sample in window {
        let x = f64::from(*sample) / 32768.0;
        let s0 = x + coefficient * s1 - s2;
        s2 = s1;
        s1 = s0;
        energy += x * x;
    }
    let n = window.len() as f64;
    if (energy / n).sqrt() < TONE_LOUDNESS {
        return false;
    }
    let at_frequency = s1 * s1 + s2 * s2 - coefficient * s1 * s2;
    2.0 * at_frequency / (n * energy) >= TONE_SHARE
}

/// Makes test sound: `seconds` of silence with a sine at `hz` (half of full
/// scale) wherever a `[from, to)` range of `tones` says. For tests and
/// benchmarks.
pub fn tone(sample_rate: u32, seconds: f64, hz: f64, tones: &[(f64, f64)]) -> Vec<i16> {
    let count = (seconds * f64::from(sample_rate)).round() as usize;
    (0..count)
        .map(|i| {
            let t = i as f64 / f64::from(sample_rate);
            if tones.iter().any(|(from, to)| t >= *from && t < *to) {
                ((2.0 * std::f64::consts::PI * hz * t).sin() * 16384.0) as i16
            } else {
                0
            }
        })
        .collect()
}

/// The mean brightness of each grid cell. Reads every pixel of the frame.
fn cell_means(frame: &Frame<'_>) -> Grid {
    let width = frame.width as usize;
    let height = frame.height as usize;
    let bytes_per_pixel = frame.format.bytes_per_pixel();
    let stride = width * bytes_per_pixel;
    let mut grid = [[0u8; GRID_COLUMNS]; GRID_ROWS];

    for (row, cells) in grid.iter_mut().enumerate() {
        let y0 = row * height / GRID_ROWS;
        let y1 = (row + 1) * height / GRID_ROWS;
        let mut sums = [0u64; GRID_COLUMNS];
        for y in y0..y1 {
            let line = &frame.data[y * stride..(y + 1) * stride];
            for (column, sum) in sums.iter_mut().enumerate() {
                let x0 = column * width / GRID_COLUMNS;
                let x1 = (column + 1) * width / GRID_COLUMNS;
                let pixels = &line[x0 * bytes_per_pixel..x1 * bytes_per_pixel];
                *sum += match frame.format {
                    PixelFormat::Gray8 => pixels.iter().map(|p| u64::from(*p)).sum::<u64>(),
                    PixelFormat::Rgb24 | PixelFormat::Rgba => pixels
                        .chunks_exact(bytes_per_pixel)
                        .map(|p| u64::from(luma(p[0], p[1], p[2])))
                        .sum::<u64>(),
                };
            }
        }
        for (column, cell) in cells.iter_mut().enumerate() {
            let x0 = column * width / GRID_COLUMNS;
            let x1 = (column + 1) * width / GRID_COLUMNS;
            let count = ((x1 - x0) * (y1 - y0)) as u64;
            *cell = (sums[column] / count.max(1)) as u8;
        }
    }
    grid
}

/// BT.601 luma in integer arithmetic, 0 to 255.
fn luma(r: u8, g: u8, b: u8) -> u8 {
    ((77 * u32::from(r) + 150 * u32::from(g) + 29 * u32::from(b)) >> 8) as u8
}

/// Draws a test frame: a flat background with, optionally, the marker in the
/// top row. For tests and benchmarks.
pub fn render(width: u32, height: u32, format: PixelFormat, marker: Option<u8>, background: u8) -> Vec<u8> {
    let (w, h) = (width as usize, height as usize);
    let bytes_per_pixel = format.bytes_per_pixel();
    let mut data = vec![background; w * h * bytes_per_pixel];
    if let Some(value) = marker {
        let y1 = h / GRID_ROWS;
        for cell in 0..MARKER_CELLS {
            let white = match cell {
                0 | 11 => true,
                1 | 10 => false,
                bit => (value >> (9 - bit)) & 1 == 1,
            };
            let level = if white { 255 } else { 0 };
            let x0 = cell * w / GRID_COLUMNS;
            let x1 = (cell + 1) * w / GRID_COLUMNS;
            for y in 0..y1 {
                let start = (y * w + x0) * bytes_per_pixel;
                let end = (y * w + x1) * bytes_per_pixel;
                data[start..end].fill(level);
            }
        }
    }
    data
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detector(options: Value) -> TestPattern {
        TestPattern::from_options(&options).unwrap()
    }

    fn push(d: &mut TestPattern, format: PixelFormat, at: f64, marker: Option<u8>, background: u8) -> Vec<Observation> {
        let data = render(320, 180, format, marker, background);
        d.push_video(&Frame::new(320, 180, format, &data, at).unwrap()).unwrap()
    }

    #[test]
    fn reads_every_marker_value_in_every_format() {
        for format in [PixelFormat::Gray8, PixelFormat::Rgb24, PixelFormat::Rgba] {
            let mut d = detector(json!({}));
            for value in 0..=255u8 {
                let seen = push(&mut d, format, f64::from(value), Some(value), 60);
                assert_eq!(
                    seen,
                    vec![Observation::new("marker", f64::from(value), json!({ "value": value }))],
                    "{:?} value {}",
                    format,
                    value
                );
            }
        }
    }

    #[test]
    fn reports_a_marker_once_until_it_changes_or_comes_back() {
        let mut d = detector(json!({}));
        assert_eq!(push(&mut d, PixelFormat::Gray8, 0.0, Some(7), 60).len(), 1);
        assert_eq!(push(&mut d, PixelFormat::Gray8, 0.1, Some(7), 60), vec![]);
        assert_eq!(push(&mut d, PixelFormat::Gray8, 0.2, None, 60), vec![]);
        assert_eq!(
            push(&mut d, PixelFormat::Gray8, 0.3, Some(7), 60),
            vec![Observation::new("marker", 0.3, json!({ "value": 7 }))]
        );
    }

    #[test]
    fn a_frame_without_the_guard_cells_has_no_marker() {
        let mut d = detector(json!({}));
        assert_eq!(push(&mut d, PixelFormat::Rgb24, 0.0, None, 255), vec![Observation::new("flash", 0.0, json!({}))]);
        let mut d = detector(json!({}));
        assert_eq!(push(&mut d, PixelFormat::Rgb24, 0.0, None, 0), vec![]);
    }

    #[test]
    fn reports_a_flash_once_and_the_scene_changes_around_it() {
        let mut d = detector(json!({}));
        assert_eq!(push(&mut d, PixelFormat::Gray8, 0.0, None, 40), vec![]);
        assert_eq!(
            push(&mut d, PixelFormat::Gray8, 0.25, None, 250),
            vec![
                Observation::new("flash", 0.25, json!({})),
                Observation::new("scene-change", 0.25, json!({ "score": 0.824 })),
            ]
        );
        assert_eq!(push(&mut d, PixelFormat::Gray8, 0.5, None, 250), vec![]);
        assert_eq!(
            push(&mut d, PixelFormat::Gray8, 0.75, None, 40),
            vec![Observation::new("scene-change", 0.75, json!({ "score": 0.824 }))]
        );
    }

    #[test]
    fn a_small_change_is_not_a_scene_change_unless_the_threshold_says_so() {
        let mut d = detector(json!({}));
        push(&mut d, PixelFormat::Gray8, 0.0, None, 100);
        assert_eq!(push(&mut d, PixelFormat::Gray8, 0.1, None, 130), vec![]);
        let mut d = detector(json!({ "sceneThreshold": 0.1 }));
        push(&mut d, PixelFormat::Gray8, 0.0, None, 100);
        assert_eq!(
            push(&mut d, PixelFormat::Gray8, 0.1, None, 130),
            vec![Observation::new("scene-change", 0.1, json!({ "score": 0.118 }))]
        );
    }

    #[test]
    fn rejects_frames_that_are_too_small_and_options_it_does_not_know() {
        let mut d = detector(json!({}));
        let data = vec![0u8; 16 * 9];
        let error = d.push_video(&Frame::new(16, 9, PixelFormat::Gray8, &data, 0.0).unwrap()).unwrap_err();
        assert_eq!(error.0, "test-pattern: a frame must be at least 32x18, got 16x9");

        let error = TestPattern::from_options(&json!({ "threshold": 1 })).err().unwrap();
        assert_eq!(error.0, "test-pattern: unknown option \"threshold\"");
        let error = TestPattern::from_options(&json!({ "sceneThreshold": 0 })).err().unwrap();
        assert_eq!(error.0, "test-pattern: sceneThreshold must be a number above 0 and at most 1");
    }

    #[test]
    fn a_frame_must_match_its_size() {
        let data = vec![0u8; 100];
        let error = Frame::new(320, 180, PixelFormat::Rgb24, &data, 0.0).unwrap_err();
        assert_eq!(error.0, "frame data is 100 bytes, but 320x180 Rgb24 needs 172800");
    }

    #[test]
    fn simulated_work_takes_about_as_long_as_asked() {
        let mut d = detector(json!({ "simulateWorkMs": 20 }));
        let started = std::time::Instant::now();
        push(&mut d, PixelFormat::Gray8, 0.0, None, 0);
        let took = started.elapsed();
        assert!(took >= Duration::from_millis(20) && took < Duration::from_millis(200), "{:?}", took);
    }

    fn hear(d: &mut TestPattern, samples: &[i16], at: f64) -> Vec<Observation> {
        d.push_audio(&Audio::new(16_000, samples, at).unwrap()).unwrap()
    }

    #[test]
    fn says_what_it_wants_and_options_change_it() {
        let wants = detector(json!({})).wants();
        assert_eq!(wants.video, Some(DEFAULT_VIDEO));
        assert_eq!(wants.audio, Some(AudioWants { sample_rate: 16_000 }));

        let wants = detector(json!({
            "video": { "fps": 30, "width": 1280, "height": 720, "format": "rgb24",
                       "region": { "x": 0.0, "y": 0.5, "width": 1.0, "height": 0.5 } },
            "audio": false
        }))
        .wants();
        assert_eq!(
            wants.to_json(),
            json!({
                "video": { "fps": 30.0, "width": 1280, "height": 720, "format": "rgb24",
                           "region": { "x": 0.0, "y": 0.5, "width": 1.0, "height": 0.5 } },
                "audio": null
            })
        );
        assert_eq!(detector(json!({ "video": false, "audio": { "sampleRate": 48000 } })).wants().to_json(),
            json!({ "video": null, "audio": { "sampleRate": 48000 } }));

        for (options, message) in [
            (json!({ "video": false, "audio": false }), "test-pattern: video and audio cannot both be off"),
            (json!({ "audio": { "sampleRate": 44100, "toneHz": 30000 } }), "test-pattern: audio.toneHz must be below half the sample rate"),
            (json!({ "audio": { "sampleRate": 11025 } }), "test-pattern: audio.sampleRate must be a multiple of 100 from 8000 to 192000"),
            (json!({ "video": { "size": 1 } }), "test-pattern: unknown option \"video.size\""),
            (json!({ "video": { "region": { "x": 0.5, "y": 0, "width": 0.6, "height": 1 } } }), "test-pattern: video.region must lie inside the picture and not be empty"),
        ] {
            assert_eq!(TestPattern::from_options(&options).err().unwrap().0, message);
        }
    }

    #[test]
    fn hears_a_tone_start_and_stop_to_the_hundredth_of_a_second() {
        let sound = tone(16_000, 3.0, 1000.0, &[(1.0, 1.5), (2.25, 2.3)]);
        let expected = vec![
            Observation::new("tone", 1.0, json!({ "hz": 1000.0 })),
            Observation::new("tone-end", 1.5, json!({ "seconds": 0.5 })),
            Observation::new("tone", 2.25, json!({ "hz": 1000.0 })),
            Observation::new("tone-end", 2.3, json!({ "seconds": 0.05 })),
        ];
        // In one run, in tenths of a second, and in runs that do not line up
        // with the detector's windows: the same answer every time.
        for chunk in [48_000usize, 1600, 1234, 7] {
            let mut d = detector(json!({}));
            let mut seen = Vec::new();
            for (index, samples) in sound.chunks(chunk).enumerate() {
                seen.extend(hear(&mut d, samples, (index * chunk) as f64 / 16_000.0));
            }
            seen.extend(d.finish().unwrap());
            assert_eq!(seen, expected, "runs of {} samples", chunk);
        }
    }

    #[test]
    fn other_sounds_are_not_the_tone() {
        // Another pitch, a tone too quiet to count, and noise.
        let mut d = detector(json!({}));
        assert_eq!(hear(&mut d, &tone(16_000, 1.0, 440.0, &[(0.0, 1.0)]), 0.0), vec![]);
        let quiet: Vec<i16> = tone(16_000, 1.0, 1000.0, &[(0.0, 1.0)]).iter().map(|s| s / 64).collect();
        assert_eq!(hear(&mut d, &quiet, 1.0), vec![]);
        let mut x: u32 = 12345;
        let noise: Vec<i16> = (0..16_000)
            .map(|_| {
                x = x.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                (x >> 16) as i16
            })
            .collect();
        assert_eq!(hear(&mut d, &noise, 2.0), vec![]);
        // A detector listening for 440 Hz hears the first one.
        let mut d = detector(json!({ "audio": { "toneHz": 440 } }));
        assert_eq!(
            hear(&mut d, &tone(16_000, 1.0, 440.0, &[(0.0, 1.0)]), 0.0),
            vec![Observation::new("tone", 0.0, json!({ "hz": 440.0 }))]
        );
    }

    #[test]
    fn a_tone_still_sounding_at_the_end_is_reported_by_finish_and_a_gap_ends_it() {
        let sound = tone(16_000, 1.0, 1000.0, &[(0.5, 1.0)]);
        let mut d = detector(json!({}));
        assert_eq!(hear(&mut d, &sound, 10.0), vec![Observation::new("tone", 10.5, json!({ "hz": 1000.0 }))]);
        assert_eq!(d.finish().unwrap(), vec![Observation::new("tone-end", 11.0, json!({ "seconds": 0.5 }))]);

        // Sound that resumes five seconds later: the tone ended where the
        // sound stopped, and times follow the new run.
        let mut d = detector(json!({}));
        hear(&mut d, &sound, 0.0);
        assert_eq!(
            hear(&mut d, &sound, 6.0),
            vec![
                Observation::new("tone-end", 1.0, json!({ "seconds": 0.5 })),
                Observation::new("tone", 6.5, json!({ "hz": 1000.0 })),
            ]
        );
    }

    #[test]
    fn refuses_media_it_did_not_ask_for() {
        let mut d = detector(json!({ "audio": false }));
        let error = d.push_audio(&Audio::new(16_000, &[0; 160], 0.0).unwrap()).unwrap_err();
        assert_eq!(error.0, "test-pattern: sound was pushed, but the audio option is off");
        let mut d = detector(json!({}));
        let error = d.push_audio(&Audio::new(48_000, &[0; 480], 0.0).unwrap()).unwrap_err();
        assert_eq!(error.0, "test-pattern: sound at 48000 samples a second was pushed, but 16000 was asked for");
    }
}
