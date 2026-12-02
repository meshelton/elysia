//! One frame in, one `FrameReading` out: everything the picture says at that
//! moment, before any judgement about what it means over time (that is
//! `machine.rs`).
//!
//! The reader keeps two small things between frames. Stock icons differ per
//! character, so their look is learned from the first three seconds of each
//! game (the HUD is up through the countdown) and kept to count them later.
//! And names and portraits are only compared about once a second, because
//! they do not change during a game and comparing is the expensive part.

use crate::data::{Data, PLACE_SHRINK, SPLASH_SHRINK};
use crate::hud::{self, Guess, LineColour};
use crate::image::{best_match, masked_ncc, Frame, Patch, Rect};
use crate::layout;
use crate::percent::{self, PercentReading};
use serde::{Deserialize, Serialize};

/// What one damage meter shows in one frame.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SlotReading {
    /// The line's colour; `None` when the line was hidden in this frame.
    pub colour: Option<LineColour>,
    /// How many stock icons are showing; `None` when they cannot be counted
    /// (their look is not known yet, or the line is hidden).
    pub stocks: Option<u8>,
    /// Only on the frames where names and portraits are compared.
    pub name: Option<Guess>,
    pub character: Option<Guess>,
    /// Only on the frames where the damage number is read, and only when a
    /// number could be read.
    pub percent: Option<PercentReading>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HudReading {
    pub players: usize,
    pub slots: Vec<SlotReading>,
}

/// The placement digits of the results screen.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ResultsReading {
    pub players: usize,
    /// Each panel's placement (1 = winner), left to right = port order.
    pub places: Vec<u8>,
    /// The weakest digit match among the panels, -1..1.
    pub score: f32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FrameReading {
    pub at: f64,
    pub hud: Option<HudReading>,
    /// How much the frame looks like the "GAME!" / "GO!" splash and the arena
    /// lobby, -1..1.
    pub game_splash: f32,
    pub go_splash: f32,
    pub lobby: f32,
    pub results: Option<ResultsReading>,
}

/// Placement digits have to match at least this well, every panel.
pub const PLACE_MIN: f32 = 0.6;
/// A stock place holds the icon when it is closer to the icon's look than
/// this (see `hud::patch_distance`).
const ICON_MAX_DISTANCE: f32 = 32.0;
/// How far (pixels, each way) a shaking meter's icons are followed.
const ICON_SHAKE: i32 = 5;
/// The icon's look is taken from this many frames at the start of a game.
const ICON_LEARN_FRAMES: usize = 15;
/// See `learn_icon`.
const ICON_STEADY: f32 = 10.0;
/// After this long without a HUD the next HUD is taken for a new game, and
/// the icons are learned afresh.
const NEW_GAME_GAP: f64 = 6.0;

/// What is known of a meter's stock icon in the game being watched.
#[derive(Clone)]
enum IconLook {
    /// The first place's patch in each frame so far.
    Learning(Vec<Vec<f32>>),
    /// The icon's look, and which of the patch's pixels are icon: the ones
    /// that kept their colour while the stage moved behind them.
    Known { look: Vec<f32>, steady: Vec<bool> },
}

/// Work out an icon's look from the first place's patches over the opening
/// frames: per value the middle one, and per pixel whether it held steady
/// (within `ICON_STEADY` levels of the middle on average, in every colour).
/// Small icons leave stage showing at the patch's corners; those pixels
/// would otherwise count against a match whenever the stage changes. If the
/// stage did not move at all, or the icon is tiny, every pixel is kept.
fn learn_icon(seen: &[Vec<f32>]) -> IconLook {
    let n = seen[0].len();
    let mut look = vec![0f32; n];
    let mut spread = vec![0f32; n];
    for i in 0..n {
        let mut values: Vec<f32> = seen.iter().map(|p| p[i]).collect();
        values.sort_by(|a, b| a.partial_cmp(b).unwrap());
        look[i] = values[values.len() / 2];
        spread[i] = values.iter().map(|v| (v - look[i]).abs()).sum::<f32>() / values.len() as f32;
    }
    let mut steady: Vec<bool> = (0..n / 3).map(|p| spread[p * 3..p * 3 + 3].iter().all(|s| *s <= ICON_STEADY)).collect();
    if steady.iter().filter(|s| **s).count() < n / 3 / 4 {
        steady = vec![true; n / 3];
    }
    IconLook::Known { look, steady }
}

/// Is `at` in a later slot of the `every`-second grid than the one last read
/// in? If so, remember it. (The small nudge keeps times like 0.6000000001
/// and 0.5999999999 in the same slot.)
fn new_slot(at: f64, every: f64, last: &mut i64) -> bool {
    if every <= 0.0 {
        return true;
    }
    let slot = (at / every + 1e-6).floor() as i64;
    if slot == *last {
        return false;
    }
    *last = slot;
    true
}

pub struct Reader {
    pub data: Data,
    /// Seconds between name/portrait comparisons, and between readings of
    /// the damage numbers. Time is cut into slots of this length and the
    /// first frame with a HUD in each slot is read, so two runs over the same
    /// footage read the same frames. 0 = every frame.
    pub identity_every: f64,
    pub percent_every: f64,
    /// How many of a game's first frames the stock icons' look is taken from.
    pub icon_learn_frames: usize,
    /// The slot last read in.
    identity_slot: i64,
    percent_slot: i64,
    last_hud: f64,
    /// Each meter's stock icon.
    icons: Vec<IconLook>,
}

impl Reader {
    pub fn new(data: Data) -> Reader {
        Reader {
            data,
            identity_every: 1.0,
            percent_every: 0.4,
            icon_learn_frames: ICON_LEARN_FRAMES,
            identity_slot: i64::MIN,
            percent_slot: i64::MIN,
            last_hud: f64::MIN,
            icons: Vec::new(),
        }
    }

    /// A reader for pictures arriving at about `fps` a second. The stock
    /// icons' look is learned from the first three seconds at five frames a
    /// second, and from the first twelve frames at lower rates (five were
    /// tried: the look learned was too rough, and counts flickered).
    pub fn for_rate(data: Data, fps: f64) -> Reader {
        let mut reader = Reader::new(data);
        if fps < 4.0 {
            reader.icon_learn_frames = 12;
        }
        reader
    }

    pub fn read(&mut self, at: f64, frame: &Frame) -> FrameReading {
        let splash = |rect: Rect, templates: &[crate::image::Template]| -> f32 {
            if templates.is_empty() {
                return 0.0;
            }
            let patch = Patch::from_frame(frame, rect, SPLASH_SHRINK);
            templates.iter().map(|t| masked_ncc(&patch, 0, 0, t)).fold(-1.0, f32::max)
        };
        let game_splash = splash(layout::GAME_SPLASH, &self.data.game_splash);
        let go_splash = splash(layout::GO_SPLASH, &self.data.go_splash);
        let lobby = splash(layout::LOBBY_BAR, &self.data.lobby_bar);

        let lines = hud::read_hud_lines(frame);
        let hud = lines.map(|lines| {
            if at - self.last_hud > NEW_GAME_GAP || self.icons.len() != lines.players {
                self.icons = vec![IconLook::Learning(Vec::new()); lines.players];
                self.identity_slot = i64::MIN;
            }
            self.last_hud = at;
            let identity = new_slot(at, self.identity_every, &mut self.identity_slot);
            let read_percent = new_slot(at, self.percent_every, &mut self.percent_slot);
            let ends = layout::line_right_ends(lines.players).unwrap();
            let slots = (0..lines.players)
                .map(|slot| {
                    let colour = lines.lines[slot].map(|l| l.0);
                    let stocks = if colour.is_some() { self.count_stocks(frame, slot, ends[slot]) } else { None };
                    let (name, character) = if identity && colour.is_some() {
                        (
                            hud::read_name(frame, ends[slot], &self.data.names),
                            hud::read_portrait(frame, ends[slot], &self.data.characters),
                        )
                    } else {
                        (None, None)
                    };
                    let percent = if read_percent && colour.is_some() {
                        percent::read_percent(frame, ends[slot], &self.data.digits)
                    } else {
                        None
                    };
                    SlotReading { colour, stocks, name, character, percent }
                })
                .collect();
            HudReading { players: lines.players, slots }
        });

        // The results screen is never up together with the HUD.
        let results = if hud.is_none() { self.read_results(frame) } else { None };
        FrameReading { at, hud, game_splash, go_splash, lobby, results }
    }

    /// Count a meter's stock icons: the rightmost place that looks like the
    /// icon. The icon's look is the middle value, pixel by pixel, of
    /// the first place over the game's first frames: every player starts
    /// with at least one stock, and the stage behind moves while the icon
    /// does not.
    fn count_stocks(&mut self, frame: &Frame, slot: usize, right_end: i32) -> Option<u8> {
        if let IconLook::Learning(seen) = &mut self.icons[slot] {
            seen.push(hud::stock_patch(frame, right_end, 0, (0, 0)));
            if seen.len() >= self.icon_learn_frames {
                self.icons[slot] = learn_icon(seen);
            }
        }
        let IconLook::Known { look, steady } = &self.icons[slot] else { return None };
        let distance = |i: usize, shift: (i32, i32)| -> f32 {
            let patch = hud::stock_patch(frame, right_end, i, shift);
            let (mut sum, mut n) = (0f32, 0f32);
            for (k, (a, b)) in look.iter().zip(&patch).enumerate() {
                if steady[k / 3] {
                    sum += (a - b).abs();
                    n += 1.0;
                }
            }
            sum / n
        };
        // A hit shakes the whole meter for a moment, icons and all. Find
        // where they are now: the shift at which some place matches best.
        // (Not simply the first place: at high damage the game blinks the
        // first icon grey, about once a second.)
        let places = layout::MAX_STOCK_ICONS;
        let mut best = (f32::MAX, (0, 0));
        for dy in -ICON_SHAKE..=ICON_SHAKE {
            for dx in -ICON_SHAKE..=ICON_SHAKE {
                let nearest = (0..places).map(|i| distance(i, (dx, dy))).fold(f32::MAX, f32::min);
                // Prefer the usual place unless a shifted one is clearly better.
                let d = nearest + 0.3 * (dx.abs() + dy.abs()) as f32;
                if d < best.0 {
                    best = (d, (dx, dy));
                }
            }
        }
        // Stocks go from the right, so the rightmost place that holds the
        // icon gives the count.
        let count = (0..places).rev().find(|&i| distance(i, best.1) < ICON_MAX_DISTANCE).map_or(0, |i| i + 1);
        Some(count as u8)
    }

    /// Look for the results screen's placement digits, in the two-panel and
    /// the three-panel arrangement; the one whose weakest digit is strongest
    /// wins, if it is strong enough and somebody came first.
    fn read_results(&self, frame: &Frame) -> Option<ResultsReading> {
        if self.data.places.is_empty() {
            return None;
        }
        let mut best: Option<ResultsReading> = None;
        for players in [2usize, 3] {
            let mut places = Vec::new();
            let mut weakest = 1f32;
            for rect in layout::place_rects(players).unwrap() {
                let patch = Patch::from_frame(frame, rect, PLACE_SHRINK);
                let (label, score) = self
                    .data
                    .places
                    .iter()
                    .map(|t| (&t.label, best_match(&patch, t)))
                    .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap())
                    .unwrap();
                weakest = weakest.min(score);
                places.push(label.parse::<u8>().unwrap_or(0));
                if weakest < PLACE_MIN {
                    break;
                }
            }
            if weakest >= PLACE_MIN
                && places.contains(&1)
                && best.as_ref().map_or(true, |b| weakest > b.score)
            {
                best = Some(ResultsReading { players, places, score: weakest });
            }
        }
        best
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::{Rect, FRAME_H, FRAME_W};

    fn empty_data() -> Data {
        Data {
            countdown: None,
            game: None,
            game_splash: vec![],
            go_splash: vec![],
            lobby_bar: vec![],
            places: vec![],
            names: vec![],
            characters: vec![],
            digits: vec![],
        }
    }

    fn fill(buf: &mut [u8], r: Rect, c: [u8; 3]) {
        for y in r.y.max(0)..(r.y + r.h).min(FRAME_H as i32) {
            for x in r.x.max(0)..(r.x + r.w).min(FRAME_W as i32) {
                let i = (y as usize * FRAME_W + x as usize) * 3;
                buf[i..i + 3].copy_from_slice(&c);
            }
        }
    }

    /// A two-player HUD over a stage that changes every frame: lines, dark
    /// plates, and small round stock icons (so stage shows at the corners
    /// of each icon's place). `shake` moves the first meter's icons.
    fn hud_frame(seed: u32, stocks: [usize; 2], shake: (i32, i32)) -> Vec<u8> {
        let shade = (40 + (seed * 53) % 180) as u8;
        let mut buf = vec![0u8; FRAME_W * FRAME_H * 3];
        fill(&mut buf, Rect::new(0, 0, FRAME_W as i32, FRAME_H as i32), [shade, 255 - shade, shade / 2]);
        for (slot, end) in layout::LINE_RIGHT_ENDS_2.iter().enumerate() {
            fill(&mut buf, Rect::new(end - 114, 655, 114, 16), [25, 25, 25]);
            fill(&mut buf, Rect::new(end - 108, 652, 108, 3), if slot == 0 { [190, 64, 65] } else { [73, 132, 211] });
            for i in 0..stocks[slot] {
                let r = layout::stock_rect(*end, i);
                let (dx, dy) = if slot == 0 { shake } else { (0, 0) };
                for y in 0..14 {
                    for x in 0..14 {
                        let (cx, cy) = (x as f32 - 6.5, y as f32 - 6.5);
                        if cx * cx + cy * cy <= 30.0 {
                            let colour = if (x + y) % 5 < 2 { [250, 250, 250] } else { [200, 30, 30] };
                            fill(&mut buf, Rect::new(r.x + x + dx, r.y + y + dy, 1, 1), colour);
                        }
                    }
                }
            }
        }
        buf
    }

    #[test]
    fn stocks_are_counted_over_a_changing_stage_and_a_shaking_meter() {
        let mut reader = Reader::new(empty_data());
        let mut counts = Vec::new();
        let script: [([usize; 2], (i32, i32)); 5] =
            [([3, 3], (0, 0)), ([3, 2], (0, 0)), ([3, 2], (4, -3)), ([1, 2], (0, 0)), ([0, 2], (0, 0))];
        let mut frame_no = 0u32;
        for (step, (stocks, shake)) in script.iter().enumerate() {
            // The first step is long enough to learn the icons from.
            for _ in 0..if step == 0 { 20 } else { 3 } {
                let buf = hud_frame(frame_no, *stocks, *shake);
                let r = reader.read(frame_no as f64 * 0.2, &Frame::new(FRAME_W, FRAME_H, &buf));
                frame_no += 1;
                let hud = r.hud.expect("HUD not seen");
                counts.push((hud.slots[0].stocks, hud.slots[1].stocks));
            }
        }
        // Unknown while learning, then right at every step.
        assert_eq!(counts[0], (None, None));
        assert_eq!(counts[19], (Some(3), Some(3)));
        assert_eq!(&counts[20..23], &[(Some(3), Some(2)); 3]);
        assert_eq!(&counts[23..26], &[(Some(3), Some(2)); 3], "shaken meter");
        assert_eq!(&counts[26..29], &[(Some(1), Some(2)); 3]);
        assert_eq!(&counts[29..32], &[(Some(0), Some(2)); 3]);
    }

    #[test]
    fn a_blinking_first_icon_does_not_lose_the_count() {
        let mut reader = Reader::new(empty_data());
        let mut last = None;
        for frame_no in 0..26u32 {
            let mut buf = hud_frame(frame_no, [3, 3], (0, 0));
            if frame_no >= 20 && frame_no % 2 == 0 {
                // The game greys the first icon out for a moment.
                fill(&mut buf, layout::stock_rect(layout::LINE_RIGHT_ENDS_2[0], 0), [120, 120, 120]);
            }
            let r = reader.read(frame_no as f64 * 0.2, &Frame::new(FRAME_W, FRAME_H, &buf));
            last = r.hud.map(|h| h.slots[0].stocks);
            if frame_no >= 20 {
                assert_eq!(last, Some(Some(3)), "frame {frame_no}");
            }
        }
        assert!(last.is_some());
    }
}
