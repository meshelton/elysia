//! Watching a feed while it is live.
//!
//! Something else decodes the feed (GStreamer beside the relay, or ffmpeg
//! from a file for measuring) and writes what it decoded to a pipe as a
//! simple stream of records. This module reads that stream, runs the same
//! readers and the same machine as the offline pass, and hands over each
//! observation as soon as the machine is sure of it.
//!
//! ## The stream
//!
//! A sequence of records, each:
//!
//! ```text
//! 1 byte    'V' (a picture) or 'A' (sound)
//! 8 bytes   when, in seconds on the feed's own timeline (f64, little-endian)
//! 4 bytes   the payload's length (u32, little-endian)
//! payload   'V': width and height (u32 each, little-endian), then RGB24 rows
//!           'A': mono 16 kHz samples, signed 16-bit little-endian;
//!                "when" is the first sample's time
//! ```
//!
//! Pictures are expected at about one a second (the keyframes of a game
//! feed), at 1280x720. Sound is expected without gaps; a gap is filled with
//! silence and a jump back or a long gap starts the sound matching afresh.
//!
//! ## What differs from the offline pass
//!
//! * Sound hits are found in a sliding half minute instead of the whole
//!   recording. A hit is believed once a second of sound has followed it
//!   without a better match, so it arrives two to three seconds late (the
//!   machine waits that long for it).
//! * The machine runs with `Settings::for_rate` for the picture rate given.

use crate::data::Data;
use crate::image::{Frame, FRAME_H, FRAME_W};
use crate::machine::{Machine, Observation, Settings};
use crate::pipeline::Line;
use crate::reader::Reader;
use crate::sound::{self, Fingerprinter, SoundHit, SoundTemplate, HOP, ROWS_PER_SECOND, SAMPLE_RATE};
use std::io::{self, Read, Write};

/// Rows of fingerprint kept: half a minute, and trimmed back to it once ten
/// more seconds have gathered.
const KEEP_ROWS: usize = 1500;
const TRIM_AT_ROWS: usize = 2000;
/// A hit is believed when this much sound has followed it.
const LOOKAHEAD_ROWS: usize = 50;
/// No two hits of the same sound closer than this (as offline).
const MIN_GAP_SECONDS: f64 = 20.0;

/// One record of the stream.
pub enum Record {
    Picture { at: f64, width: usize, height: usize, rgb: Vec<u8> },
    Sound { at: f64, samples: Vec<f32> },
}

/// Write a picture record.
pub fn write_picture(out: &mut impl Write, at: f64, width: u32, height: u32, rgb: &[u8]) -> io::Result<()> {
    out.write_all(b"V")?;
    out.write_all(&at.to_le_bytes())?;
    out.write_all(&(rgb.len() as u32 + 8).to_le_bytes())?;
    out.write_all(&width.to_le_bytes())?;
    out.write_all(&height.to_le_bytes())?;
    out.write_all(rgb)
}

/// Write a sound record from raw signed 16-bit little-endian samples.
pub fn write_sound(out: &mut impl Write, at: f64, s16le: &[u8]) -> io::Result<()> {
    out.write_all(b"A")?;
    out.write_all(&at.to_le_bytes())?;
    out.write_all(&(s16le.len() as u32).to_le_bytes())?;
    out.write_all(s16le)
}

/// Read the next record; `None` at a clean end of the stream.
pub fn read_record(input: &mut impl Read) -> Result<Option<Record>, String> {
    let mut head = [0u8; 13];
    match input.read(&mut head[..1]) {
        Ok(0) => return Ok(None),
        Ok(_) => {}
        Err(e) => return Err(e.to_string()),
    }
    input.read_exact(&mut head[1..]).map_err(|e| format!("the stream ended inside a record: {e}"))?;
    let at = f64::from_le_bytes(head[1..9].try_into().unwrap());
    let length = u32::from_le_bytes(head[9..13].try_into().unwrap()) as usize;
    // The largest record is one picture; anything far beyond is not this protocol.
    if length > FRAME_W * FRAME_H * 3 * 4 {
        return Err(format!("a record of {length} bytes is not a picture or sound"));
    }
    let mut payload = vec![0u8; length];
    input.read_exact(&mut payload).map_err(|e| format!("the stream ended inside a record: {e}"))?;
    match head[0] {
        b'V' => {
            if length < 8 {
                return Err("a picture record without its size".into());
            }
            let width = u32::from_le_bytes(payload[0..4].try_into().unwrap()) as usize;
            let height = u32::from_le_bytes(payload[4..8].try_into().unwrap()) as usize;
            if width * height * 3 != length - 8 {
                return Err(format!("a {width}x{height} picture of {} bytes", length - 8));
            }
            payload.drain(..8);
            Ok(Some(Record::Picture { at, width, height, rgb: payload }))
        }
        b'A' => {
            let samples = payload.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();
            Ok(Some(Record::Sound { at, samples }))
        }
        other => Err(format!("unknown record type {other:#x}")),
    }
}

/// Finds the countdown and "GAME!" in sound as it arrives.
pub struct LiveSound {
    templates: Vec<SoundTemplate>,
    fingerprinter: Fingerprinter,
    /// The time of the first sample handed to this fingerprinter.
    origin: Option<f64>,
    /// Samples handed to it since.
    pushed: u64,
    /// Rows dropped from the front of its list.
    dropped: usize,
    /// Rows there were at the last look for hits.
    looked_at: usize,
    /// When each template was last heard.
    last_hit: Vec<f64>,
    /// Seconds of silence put in for gaps, and times the matching started over.
    pub filled_seconds: f64,
    pub restarts: u32,
}

impl LiveSound {
    pub fn new(templates: Vec<SoundTemplate>) -> LiveSound {
        let last_hit = vec![f64::MIN; templates.len()];
        LiveSound {
            templates,
            fingerprinter: Fingerprinter::new(),
            origin: None,
            pushed: 0,
            dropped: 0,
            looked_at: 0,
            last_hit,
            filled_seconds: 0.0,
            restarts: 0,
        }
    }

    /// Seconds of sound taken in since the last restart.
    pub fn seconds(&self) -> f64 {
        self.pushed as f64 / SAMPLE_RATE as f64
    }

    fn restart(&mut self, at: f64) {
        self.fingerprinter = Fingerprinter::new();
        self.origin = Some(at);
        self.pushed = 0;
        self.dropped = 0;
        self.looked_at = 0;
    }

    /// Hand in samples whose first is at `at`; returns the hits that are now certain.
    pub fn push(&mut self, at: f64, samples: &[f32]) -> Vec<SoundHit> {
        match self.origin {
            None => self.restart(at),
            Some(origin) => {
                let expected = origin + self.pushed as f64 / SAMPLE_RATE as f64;
                let late = at - expected;
                if late > 0.1 && late < 10.0 {
                    // A hole (lost packets): silence keeps the timeline whole.
                    let missing = (late * SAMPLE_RATE as f64) as usize;
                    self.fingerprinter.push(&vec![0.0; missing]);
                    self.pushed += missing as u64;
                    self.filled_seconds += late;
                } else if late.abs() >= 0.1 {
                    // Time went backwards or leapt: nothing before this lines up with what follows.
                    self.restarts += 1;
                    self.restart(at);
                } else {
                    // The sender's sample clock and this timeline drift apart slowly; follow it.
                    self.origin = Some(origin + late * 0.05);
                }
            }
        }
        self.fingerprinter.push(samples);
        self.pushed += samples.len() as u64;

        let rows = self.dropped + self.fingerprinter.rows.len();
        if rows < self.looked_at + ROWS_PER_SECOND as usize {
            return Vec::new();
        }
        self.looked_at = rows;
        let origin = self.origin.unwrap();
        let mut hits = Vec::new();
        for (n, t) in self.templates.iter().enumerate() {
            let whiten = (t.whiten_seconds * ROWS_PER_SECOND) as usize;
            let feat = sound::prepare(&self.fingerprinter.rows, t.whiten_seconds);
            let scores = sound::match_scores(&feat, t);
            // A score is final once the running average it was whitened with
            // has all its rows; a peak is a peak once sound has followed it.
            let Some(settled) = scores.len().checked_sub(whiten + LOOKAHEAD_ROWS) else { continue };
            let first = if self.dropped > 0 { whiten } else { 0 };
            for i in sound::peaks(&scores, t.threshold, (MIN_GAP_SECONDS * ROWS_PER_SECOND as f64) as usize) {
                if i < first || i >= settled {
                    continue;
                }
                let hit_at = origin + ((self.dropped + i) * HOP) as f64 / SAMPLE_RATE as f64 + t.anchor_seconds as f64;
                if hit_at - self.last_hit[n] < MIN_GAP_SECONDS {
                    continue;
                }
                self.last_hit[n] = hit_at;
                hits.push(SoundHit { name: t.name.clone(), at: hit_at, score: scores[i] });
            }
        }
        if self.fingerprinter.rows.len() > TRIM_AT_ROWS {
            let drop = self.fingerprinter.rows.len() - KEEP_ROWS;
            self.fingerprinter.rows.drain(..drop);
            self.dropped += drop;
        }
        hits
    }
}

/// What a live run took in, for its last line of log.
#[derive(Default, Debug, Clone)]
pub struct Counts {
    pub pictures: u64,
    pub sound_seconds: f64,
    pub observations: u64,
    pub sound_hits: u64,
}

/// The settings for a live feed at about `rate` pictures a second: those of
/// `Settings::for_rate`, waiting longer for the sound's half of a start or
/// an end, because a live hit arrives late: a sound is only known once all
/// of its reference has gone by (the "GAME!" reference runs 4.5 s past the
/// call) and a second more has confirmed the peak. Waiting 7.5 s lets the
/// heard time, which is finer than a picture a second, date the end. So a
/// start is told about eight seconds after "GO!" and an end about eight
/// after "GAME!".
pub fn settings(rate: f64) -> Settings {
    let s = Settings::for_rate(rate);
    Settings { merge_window: s.merge_window.max(7.5), ..s }
}

/// Read a stream to its end, handing each observation to `emit` as it
/// becomes certain. `progress` is called about every ten seconds of feed.
/// `record` is given every reading and sound hit as it is made (for a
/// readings file that `smash-detect replay` can run again).
pub fn run(
    input: &mut impl Read,
    data: Data,
    rate: f64,
    mut emit: impl FnMut(&Observation),
    mut progress: impl FnMut(f64, &Counts),
    mut record: impl FnMut(&Line),
) -> Result<Counts, String> {
    let templates: Vec<SoundTemplate> = [&data.countdown, &data.game].into_iter().flatten().cloned().collect();
    let mut sound = LiveSound::new(templates);
    let mut reader = Reader::for_rate(data, rate);
    let mut machine = Machine::new(settings(rate));
    let mut counts = Counts::default();
    let mut told = f64::MIN;
    while let Some(next) = read_record(input)? {
        let now = match next {
            Record::Sound { at, samples } => {
                counts.sound_seconds += samples.len() as f64 / SAMPLE_RATE as f64;
                for hit in sound.push(at, &samples) {
                    counts.sound_hits += 1;
                    record(&Line::Sound(hit.clone()));
                    machine.push_sound(hit);
                }
                at
            }
            Record::Picture { at, width, height, rgb } => {
                if width != FRAME_W || height != FRAME_H {
                    return Err(format!("pictures must be {FRAME_W}x{FRAME_H}, not {width}x{height}"));
                }
                counts.pictures += 1;
                let reading = reader.read(at, &Frame::new(FRAME_W, FRAME_H, &rgb));
                record(&Line::Frame(reading.clone()));
                for o in machine.push_frame(&reading) {
                    counts.observations += 1;
                    emit(&o);
                }
                at
            }
        };
        if now - told >= 10.0 {
            told = now;
            progress(now, &counts);
        }
    }
    for o in machine.finish() {
        counts.observations += 1;
        emit(&o);
    }
    Ok(counts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sound::{find_hits, fingerprint, learn, prepare};

    /// A made-up "call": three short tones, the same every time.
    fn call(samples: &mut [f32], at: usize) {
        for (n, hz) in [600.0f32, 900.0, 1400.0].into_iter().enumerate() {
            let start = at + n * 3200;
            for i in 0..2400 {
                let t = i as f32 / SAMPLE_RATE as f32;
                samples[start + i] += 0.5 * (2.0 * std::f32::consts::PI * hz * t).sin();
            }
        }
    }

    /// Two minutes of noise with the call at 20 s, 55 s and 100 s.
    fn night() -> (Vec<f32>, SoundTemplate) {
        let mut seed = 7u32;
        let mut noise = || {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 8) as f32 / (1u32 << 24) as f32 - 0.5
        };
        let mut samples: Vec<f32> = (0..120 * SAMPLE_RATE).map(|_| 0.05 * noise()).collect();
        for at in [20, 55, 100] {
            call(&mut samples, at * SAMPLE_RATE);
        }
        let rows = prepare(&fingerprint(&samples), 1.0);
        // Each example's window begins half a second before its call.
        let learned = learn(&rows, &[975, 2725], 100, 10, 0.55);
        let template = SoundTemplate {
            name: "countdown".into(),
            examples: 2,
            source: "test".into(),
            whiten_seconds: 1.0,
            anchor_seconds: 0.5,
            threshold: 0.6,
            mask: learned.mask,
            rows: learned.rows,
        };
        (samples, template)
    }

    #[test]
    fn live_hits_are_the_offline_hits() {
        let (samples, template) = night();
        let offline = find_hits(&fingerprint(&samples), 300.0, &template);
        assert_eq!(offline.len(), 3, "{offline:?}");

        let mut live = LiveSound::new(vec![template]);
        let mut found = Vec::new();
        // A tenth of a second at a time, as a decoder hands it over.
        for (n, chunk) in samples.chunks(1600).enumerate() {
            let at = 300.0 + n as f64 * 0.1;
            for hit in live.push(at, chunk) {
                // Certain within a few seconds of the call.
                assert!(at - hit.at < 5.0, "hit at {} told at {at}", hit.at);
                found.push(hit);
            }
        }
        assert_eq!(found.len(), 3, "{found:?}");
        for (a, b) in found.iter().zip(&offline) {
            assert!((a.at - b.at).abs() < 0.03, "{a:?} against {b:?}");
            assert!((a.score - b.score).abs() < 0.05, "{a:?} against {b:?}");
        }
    }

    #[test]
    fn a_hole_is_filled_and_a_jump_starts_over() {
        let (samples, template) = night();
        let mut live = LiveSound::new(vec![template]);
        let mut found = Vec::new();
        for (n, chunk) in samples.chunks(1600).enumerate() {
            // Two seconds lost at 40 s; the timeline leaps an hour at 80 s.
            if (400..420).contains(&n) {
                continue;
            }
            let at = n as f64 * 0.1 + if n >= 800 { 3600.0 } else { 0.0 };
            found.extend(live.push(at, chunk));
        }
        let times: Vec<i64> = found.iter().map(|h| h.at.round() as i64).collect();
        assert_eq!(times, [20, 55, 3700], "{found:?}");
        assert!((live.filled_seconds - 2.0).abs() < 0.2);
        assert_eq!(live.restarts, 1);
    }

    #[test]
    fn records_survive_the_pipe() {
        let mut pipe = Vec::new();
        write_sound(&mut pipe, 1.5, &[0, 0x40, 0, 0xc0]).unwrap();
        write_picture(&mut pipe, 2.0, 2, 1, &[1, 2, 3, 4, 5, 6]).unwrap();
        let mut input = &pipe[..];
        match read_record(&mut input).unwrap().unwrap() {
            Record::Sound { at, samples } => {
                assert_eq!(at, 1.5);
                assert_eq!(samples, [0.5, -0.5]);
            }
            _ => panic!("expected sound"),
        }
        match read_record(&mut input).unwrap().unwrap() {
            Record::Picture { at, width, height, rgb } => assert_eq!((at, width, height, rgb), (2.0, 2, 1, vec![1, 2, 3, 4, 5, 6])),
            _ => panic!("expected a picture"),
        }
        assert!(read_record(&mut input).unwrap().is_none());
        // A stream cut off inside a record is an error, not an end.
        let mut cut = &pipe[..7];
        assert!(read_record(&mut cut).is_err());
    }
}
