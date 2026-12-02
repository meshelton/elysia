//! Finding the countdown ("3, 2, 1, GO!") and the "GAME!" call by sound.
//!
//! The idea is the old site's (uploader/detect_games.py), written again here:
//!
//! * The sound becomes a "fingerprint": how loud each of 40 pitch bands is,
//!   every 20 ms (log energy, 200 Hz to 7 kHz, from 64 ms windows).
//! * For the countdown each band's running one-second average is subtracted
//!   first, so only sudden sounds (the announcer, the beeps) count and steady
//!   ones (music) mostly drop out. Then every row is centred, so loudness
//!   does not matter, only the shape.
//! * A reference fingerprint is the average of the same sound in several
//!   games, with a mask of the moments that were alike in all of them (the
//!   announcer, not the stage music). `learn` builds one; they are stored as
//!   JSON under `data/sounds/`.
//! * The recording's fingerprint is compared with the reference at every
//!   20 ms step; strong, well separated peaks are hits.

use serde::{Deserialize, Serialize};
use std::f32::consts::PI;

pub const SAMPLE_RATE: usize = 16_000;
pub const HOP: usize = 320; // 20 ms
pub const WINDOW: usize = 1024; // 64 ms
pub const BANDS: usize = 40;
pub const BAND_MIN_HZ: f32 = 200.0;
pub const BAND_MAX_HZ: f32 = 7000.0;
/// Fingerprint rows per second.
pub const ROWS_PER_SECOND: f32 = SAMPLE_RATE as f32 / HOP as f32;

pub type Row = [f32; BANDS];

/// In-place radix-2 FFT of `re`/`im` (length a power of two).
fn fft(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    let mut j = 0usize;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let ang = -2.0 * PI / len as f32;
        let (wr, wi) = (ang.cos(), ang.sin());
        let mut i = 0;
        while i < n {
            let (mut cr, mut ci) = (1f32, 0f32);
            for k in 0..len / 2 {
                let (a, b) = (i + k, i + k + len / 2);
                let tr = re[b] * cr - im[b] * ci;
                let ti = re[b] * ci + im[b] * cr;
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
                let ncr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = ncr;
            }
            i += len;
        }
        len <<= 1;
    }
}

/// Turns mono 16 kHz samples into fingerprint rows. Samples can arrive in
/// pieces of any size.
pub struct Fingerprinter {
    hann: Vec<f32>,
    /// For each FFT bin, the band it belongs to (or none).
    band_of_bin: Vec<Option<usize>>,
    pending: Vec<f32>,
    pub rows: Vec<Row>,
}

impl Default for Fingerprinter {
    fn default() -> Self {
        Self::new()
    }
}

impl Fingerprinter {
    pub fn new() -> Self {
        let hann = (0..WINDOW)
            .map(|i| 0.5 - 0.5 * (2.0 * PI * i as f32 / (WINDOW - 1) as f32).cos())
            .collect();
        let ratio = (BAND_MAX_HZ / BAND_MIN_HZ).ln();
        let band_of_bin = (0..WINDOW / 2 + 1)
            .map(|bin| {
                let hz = bin as f32 * SAMPLE_RATE as f32 / WINDOW as f32;
                if hz < BAND_MIN_HZ || hz >= BAND_MAX_HZ {
                    None
                } else {
                    let b = ((hz / BAND_MIN_HZ).ln() / ratio * BANDS as f32) as usize;
                    Some(b.min(BANDS - 1))
                }
            })
            .collect();
        Fingerprinter { hann, band_of_bin, pending: Vec::new(), rows: Vec::new() }
    }

    /// Add samples (-1..1). New rows are appended to `self.rows`.
    pub fn push(&mut self, samples: &[f32]) {
        self.pending.extend_from_slice(samples);
        let mut start = 0;
        let mut re = vec![0f32; WINDOW];
        let mut im = vec![0f32; WINDOW];
        while start + WINDOW <= self.pending.len() {
            for i in 0..WINDOW {
                re[i] = self.pending[start + i] * self.hann[i];
                im[i] = 0.0;
            }
            fft(&mut re, &mut im);
            let mut energy = [0f32; BANDS];
            for (bin, band) in self.band_of_bin.iter().enumerate() {
                if let Some(b) = band {
                    energy[*b] += re[bin] * re[bin] + im[bin] * im[bin];
                }
            }
            let mut row = [0f32; BANDS];
            for b in 0..BANDS {
                row[b] = (energy[b] + 1e-9).ln();
            }
            self.rows.push(row);
            start += HOP;
        }
        self.pending.drain(..start);
    }
}

/// Fingerprint a whole buffer at once.
pub fn fingerprint(samples: &[f32]) -> Vec<Row> {
    let mut f = Fingerprinter::new();
    f.push(samples);
    f.rows
}

/// Optionally subtract each band's running average over +-`whiten_seconds`
/// (steady sound drops out), then centre every row (loudness drops out).
pub fn prepare(rows: &[Row], whiten_seconds: f32) -> Vec<Row> {
    let n = rows.len();
    let mut out = rows.to_vec();
    let k = (whiten_seconds * ROWS_PER_SECOND) as usize;
    if k > 0 && n > 0 {
        // Prefix sums per band, with the ends repeated outward.
        let at = |i: isize| -> &Row { &rows[i.clamp(0, n as isize - 1) as usize] };
        let mut sum = [0f64; BANDS];
        for i in -(k as isize)..=(k as isize) {
            for b in 0..BANDS {
                sum[b] += at(i)[b] as f64;
            }
        }
        let width = (2 * k + 1) as f64;
        for i in 0..n {
            for b in 0..BANDS {
                out[i][b] = rows[i][b] - (sum[b] / width) as f32;
            }
            let add = at(i as isize + k as isize + 1);
            let drop = at(i as isize - k as isize);
            for b in 0..BANDS {
                sum[b] += add[b] as f64 - drop[b] as f64;
            }
        }
    }
    for row in out.iter_mut() {
        let mean = row.iter().sum::<f32>() / BANDS as f32;
        for v in row.iter_mut() {
            *v -= mean;
        }
    }
    out
}

/// A reference sound, as stored in `data/sounds/<name>.json`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SoundTemplate {
    /// "countdown" or "game".
    pub name: String,
    /// How many examples were averaged, and where they came from.
    pub examples: usize,
    pub source: String,
    /// See `prepare`. 0 = off.
    pub whiten_seconds: f32,
    /// Where in the reference the named moment is (the "GO!" call for the
    /// countdown, the start of the "GAME!" call for the ending), in seconds
    /// from the reference's first row.
    pub anchor_seconds: f32,
    /// A match at least this good is a hit.
    pub threshold: f32,
    /// One entry per row: does this moment count?
    pub mask: Vec<bool>,
    /// The averaged, prepared fingerprint.
    pub rows: Vec<Vec<f32>>,
}

/// How well the reference matches at every row of `feat` (prepared the same
/// way as the reference): a correlation, -1..1, over the masked rows only.
pub fn match_scores(feat: &[Row], t: &SoundTemplate) -> Vec<f32> {
    let m = t.rows.len();
    if feat.len() < m || m == 0 {
        return Vec::new();
    }
    let used: Vec<(usize, Row)> = (0..m)
        .filter(|&j| t.mask[j])
        .map(|j| {
            let mut r = [0f32; BANDS];
            r.copy_from_slice(&t.rows[j]);
            (j, r)
        })
        .collect();
    let t_norm = used
        .iter()
        .map(|(_, r)| r.iter().map(|v| v * v).sum::<f32>())
        .sum::<f32>()
        .sqrt();
    let row_energy: Vec<f32> = feat.iter().map(|r| r.iter().map(|v| v * v).sum()).collect();
    let n = feat.len() - m + 1;
    let mut out = vec![0f32; n];
    for (i, o) in out.iter_mut().enumerate() {
        let (mut num, mut energy) = (0f32, 0f32);
        for (j, r) in &used {
            let f = &feat[i + j];
            let mut dot = 0f32;
            for b in 0..BANDS {
                dot += f[b] * r[b];
            }
            num += dot;
            energy += row_energy[i + j];
        }
        *o = num / (energy.max(1e-12).sqrt() * t_norm + 1e-12);
    }
    out
}

/// The positions of scores at or above `threshold`, best first, keeping only
/// ones at least `min_gap` rows from a better one. Returned in time order.
pub fn peaks(scores: &[f32], threshold: f32, min_gap: usize) -> Vec<usize> {
    let mut order: Vec<usize> = (0..scores.len()).filter(|&i| scores[i] >= threshold).collect();
    order.sort_by(|&a, &b| scores[b].partial_cmp(&scores[a]).unwrap());
    let mut found: Vec<usize> = Vec::new();
    for i in order {
        if found.iter().all(|&j| i.abs_diff(j) >= min_gap) {
            found.push(i);
        }
    }
    found.sort_unstable();
    found
}

/// One place where a reference sound was heard.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct SoundHit {
    /// "countdown" or "game".
    pub name: String,
    /// The time of the reference's anchor: the "GO!" call or the "GAME!" call.
    pub at: f64,
    pub score: f32,
}

/// Hits of one reference in a raw fingerprint whose first row is at
/// `start_seconds`. Hits closer than 20 s to a better one are dropped (no two
/// games start or end that close together).
pub fn find_hits(rows: &[Row], start_seconds: f64, t: &SoundTemplate) -> Vec<SoundHit> {
    let feat = prepare(rows, t.whiten_seconds);
    let scores = match_scores(&feat, t);
    peaks(&scores, t.threshold, (20.0 * ROWS_PER_SECOND) as usize)
        .into_iter()
        .map(|i| SoundHit {
            name: t.name.clone(),
            at: start_seconds + i as f64 / ROWS_PER_SECOND as f64 + t.anchor_seconds as f64,
            score: scores[i],
        })
        .collect()
}

fn row_agreement(a: &[f32], b: &[f32]) -> f32 {
    let dot: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();
    let na: f32 = a.iter().map(|x| x * x).sum::<f32>().sqrt();
    let nb: f32 = b.iter().map(|x| x * x).sum::<f32>().sqrt();
    dot / (na * nb + 1e-9)
}

/// What `learn` hands back besides the reference: how each example lined up.
pub struct Learned {
    pub rows: Vec<Vec<f32>>,
    pub mask: Vec<bool>,
    /// For each example, the row where its window was finally placed.
    pub placed: Vec<usize>,
}

/// Build a reference from several examples of the same sound.
///
/// `feat` is the prepared fingerprint of the recording, `starts` the row
/// where each example's window roughly begins (the first one is trusted to
/// the row; the others are slid up to +-`search` rows to line up with it),
/// `length` the window's length in rows. The examples are averaged, lined up
/// once more against the average, and averaged again. The mask keeps the
/// rows that agree best with the average across all examples (the top
/// `keep` share): the announcer and crowd, not the music.
pub fn learn(feat: &[Row], starts: &[usize], length: usize, search: usize, keep: f32) -> Learned {
    let window = |s: usize| -> Vec<Vec<f32>> { feat[s..s + length].iter().map(|r| r.to_vec()).collect() };
    let mean_agreement = |a: &[Vec<f32>], s: usize| -> f32 {
        (0..length).map(|j| row_agreement(&a[j], &feat[s + j])).sum::<f32>() / length as f32
    };
    let average = |placed: &[usize]| -> Vec<Vec<f32>> {
        let mut avg = vec![vec![0f32; BANDS]; length];
        for &s in placed {
            for j in 0..length {
                for b in 0..BANDS {
                    avg[j][b] += feat[s + j][b] / placed.len() as f32;
                }
            }
        }
        avg
    };
    let align = |reference: &[Vec<f32>], guess: usize| -> usize {
        let lo = guess.saturating_sub(search);
        let hi = (guess + search).min(feat.len() - length);
        (lo..=hi)
            .max_by(|&a, &b| {
                mean_agreement(reference, a).partial_cmp(&mean_agreement(reference, b)).unwrap()
            })
            .unwrap()
    };

    let first = window(starts[0]);
    let mut placed: Vec<usize> = vec![starts[0]];
    placed.extend(starts[1..].iter().map(|&s| align(&first, s)));
    let mut avg = average(&placed);
    // Second pass: line everything (but the trusted first) up with the average.
    for i in 1..placed.len() {
        placed[i] = align(&avg, placed[i]);
    }
    avg = average(&placed);

    let mut agree = vec![0f32; length];
    for &s in &placed {
        for j in 0..length {
            agree[j] += row_agreement(&avg[j], &feat[s + j]) / placed.len() as f32;
        }
    }
    // Smooth over 5 rows (100 ms) so the mask has no single-row holes.
    let smooth: Vec<f32> = (0..length)
        .map(|j| {
            let lo = j.saturating_sub(2);
            let hi = (j + 2).min(length - 1);
            agree[lo..=hi].iter().sum::<f32>() / (hi - lo + 1) as f32
        })
        .collect();
    let mut sorted = smooth.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let cut = sorted[((1.0 - keep) * (length - 1) as f32) as usize];
    let mask = smooth.iter().map(|&a| a > cut).collect();
    Learned { rows: avg, mask, placed }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A made-up "call": three short tones, the same every time.
    fn call(samples: &mut [f32], at: usize, gain: f32) {
        for (k, hz) in [(0usize, 700.0f32), (1, 1400.0), (2, 2600.0)] {
            let start = at + k * 4000;
            for i in 0..2400 {
                let t = i as f32 / SAMPLE_RATE as f32;
                samples[start + i] += gain * (2.0 * PI * hz * t).sin() * (1.0 - i as f32 / 2400.0);
            }
        }
    }

    fn background(n: usize, seed: u32) -> Vec<f32> {
        let mut s = seed;
        (0..n)
            .map(|i| {
                s = s.wrapping_mul(1664525).wrapping_add(1013904223);
                let noise = (s >> 16) as f32 / 65536.0 - 0.5;
                0.05 * noise + 0.1 * (2.0 * PI * 330.0 * i as f32 / SAMPLE_RATE as f32).sin()
            })
            .collect()
    }

    #[test]
    fn fft_finds_a_tone() {
        let mut re: Vec<f32> = (0..64).map(|i| (2.0 * PI * 5.0 * i as f32 / 64.0).cos()).collect();
        let mut im = vec![0f32; 64];
        fft(&mut re, &mut im);
        let mag: Vec<f32> = (0..64).map(|i| (re[i] * re[i] + im[i] * im[i]).sqrt()).collect();
        assert!((mag[5] - 32.0).abs() < 1e-3);
        assert!(mag[6] < 1e-3);
    }

    #[test]
    fn a_learned_call_is_found_in_other_places_and_only_there() {
        let n = SAMPLE_RATE * 120;
        let mut x = background(n, 7);
        let calls = [10usize, 35, 61, 90, 110];
        for (i, &sec) in calls.iter().enumerate() {
            call(&mut x, sec * SAMPLE_RATE, 0.3 + 0.1 * i as f32);
        }
        let feat = prepare(&fingerprint(&x), 1.0);
        // Learn from the first three (the 2nd and 3rd given half a second off).
        let row = |sec: f32| (sec * ROWS_PER_SECOND) as usize;
        let learned = learn(&feat, &[row(9.5), row(35.0), row(60.2)], row(2.0), row(1.0), 0.55);
        // Lined up to the row (20 ms), give or take one for rounding.
        assert!(learned.placed[1].abs_diff(row(34.5)) <= 1, "placed at row {}", learned.placed[1]);
        let t = SoundTemplate {
            name: "call".into(),
            examples: 3,
            source: "test".into(),
            whiten_seconds: 1.0,
            anchor_seconds: 0.5,
            threshold: 0.5,
            mask: learned.mask,
            rows: learned.rows,
        };
        let hits = find_hits(&fingerprint(&x), 0.0, &t);
        let times: Vec<f64> = hits.iter().map(|h| h.at.round()).collect();
        assert_eq!(times, vec![10.0, 35.0, 61.0, 90.0, 110.0]);
    }
}
