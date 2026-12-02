//! Reading the damage number of a meter.
//!
//! The number is drawn in big slanted digits with a dark outline; its colour
//! runs from white through orange to dark red as damage grows, and it shakes
//! and flashes for a moment whenever the player is hit. So:
//!
//! * only the shape is matched: each pixel becomes "how bright is its
//!   brightest colour", which is high inside a digit of any colour and low
//!   on the outline;
//! * a digit template is the digit's body (bright) and the outline around it
//!   (dark); the stage beyond the outline does not count;
//! * the number is right-aligned, so the ones digit is looked for at a fixed
//!   place and the tens and hundreds each just left of the digit before;
//! * the small decimal after the number is not read;
//! * a frame where the number is mid-shake simply fails to read. The machine
//!   wants the same value twice in a row.

use crate::image::{Frame, Rect, Rgba};
use serde::{Deserialize, Serialize};

/// A pixel's brightest colour value.
#[inline]
pub fn brightness(p: [u8; 3]) -> u8 {
    p[0].max(p[1]).max(p[2])
}

/// Pixels at least this bright are a digit's body when a template is cut.
pub const GLYPH_BODY_MIN: u8 = 120;
/// Digits are matched at half size.
pub const DIGIT_SHRINK: usize = 2;
/// A digit has to match at least this well.
pub const DIGIT_MIN: f32 = 0.72;

/// Where the number is searched, relative to the meter's line end: from 136
/// pixels left of it, 100 wide; rows 592 to 652.
const SEARCH_LEFT_OF_END: i32 = 136;
const SEARCH_W: i32 = 100;
const SEARCH_Y: i32 = 592;
const SEARCH_H: i32 = 60;
/// The ones digit's template ends within this many cells of this column of
/// the shrunken search area (measured on the footage).
const ONES_RIGHT_EDGE: i32 = 49;
const ONES_SLACK: i32 = 2;
/// Neighbouring digits share an outline: the next digit's template ends
/// between this many cells left and right of where the last one begins.
const NEXT_OVERLAP: (i32, i32) = (-4, 4);

/// A grey picture, one value per cell.
#[derive(Clone, Debug)]
pub struct Grey {
    pub w: usize,
    pub h: usize,
    pub v: Vec<f32>,
}

/// A digit's shape: brightness per cell and which cells count.
#[derive(Clone, Debug)]
pub struct Glyph {
    pub digit: u8,
    pub shape: Grey,
    pub mask: Vec<bool>,
}

impl Glyph {
    /// From a picture cut by `smash-detect cut-glyph`: white body, black
    /// outline, transparent elsewhere.
    pub fn from_rgba(digit: u8, img: &Rgba) -> Glyph {
        let f = DIGIT_SHRINK;
        let (w, h) = (img.w / f, img.h / f);
        let mut v = vec![0f32; w * h];
        let mut mask = vec![false; w * h];
        for cy in 0..h {
            for cx in 0..w {
                let (mut sum, mut on) = (0f32, 0);
                for dy in 0..f {
                    for dx in 0..f {
                        let i = ((cy * f + dy) * img.w + cx * f + dx) * 4;
                        if img.px[i + 3] >= 128 {
                            on += 1;
                            sum += img.px[i] as f32;
                        }
                    }
                }
                // A cell counts only when all of it is body or outline.
                mask[cy * w + cx] = on == f * f;
                v[cy * w + cx] = sum / (f * f) as f32;
            }
        }
        Glyph { digit, shape: Grey { w, h, v }, mask }
    }
}

/// The brightness of a region, shrunk by `DIGIT_SHRINK`.
pub fn brightness_patch(frame: &Frame, rect: Rect) -> Grey {
    let f = DIGIT_SHRINK;
    let (w, h) = (rect.w as usize / f, rect.h as usize / f);
    let mut v = vec![0f32; w * h];
    for cy in 0..h {
        for cx in 0..w {
            let mut sum = 0u32;
            for dy in 0..f {
                for dx in 0..f {
                    sum += brightness(frame.px(rect.x + (cx * f + dx) as i32, rect.y + (cy * f + dy) as i32)) as u32;
                }
            }
            v[cy * w + cx] = sum as f32 / (f * f) as f32;
        }
    }
    Grey { w, h, v }
}

/// How well a glyph matches at (x, y) of a grey picture: -1..1.
fn glyph_ncc(a: &Grey, x: usize, y: usize, g: &Glyph) -> f32 {
    let s = &g.shape;
    let (mut sa, mut st, mut n) = (0f32, 0f32, 0f32);
    for gy in 0..s.h {
        for gx in 0..s.w {
            if g.mask[gy * s.w + gx] {
                sa += a.v[(y + gy) * a.w + x + gx];
                st += s.v[gy * s.w + gx];
                n += 1.0;
            }
        }
    }
    if n == 0.0 {
        return 0.0;
    }
    let (ma, mt) = (sa / n, st / n);
    let (mut num, mut da, mut dt) = (0f32, 0f32, 0f32);
    for gy in 0..s.h {
        for gx in 0..s.w {
            if g.mask[gy * s.w + gx] {
                let p = a.v[(y + gy) * a.w + x + gx] - ma;
                let q = s.v[gy * s.w + gx] - mt;
                num += p * q;
                da += p * p;
                dt += q * q;
            }
        }
    }
    // Too little contrast to be a digit (under about 12 levels).
    if da < 150.0 * n || dt <= 0.0 {
        return 0.0;
    }
    num / (da.sqrt() * dt.sqrt())
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PercentReading {
    /// The whole part of the damage number.
    pub value: u16,
    /// The weakest digit's match.
    pub score: f32,
}

/// Read the whole part of a meter's damage number, or `None` when no digit
/// stands where the ones digit should (the player is out, or the number is
/// mid-shake).
pub fn read_percent(frame: &Frame, right_end: i32, glyphs: &[Glyph]) -> Option<PercentReading> {
    if glyphs.is_empty() {
        return None;
    }
    let area = brightness_patch(frame, Rect::new(right_end - SEARCH_LEFT_OF_END, SEARCH_Y, SEARCH_W, SEARCH_H));
    // Every glyph's best match (over the few rows it can move) at every column.
    let column_scores: Vec<Vec<f32>> = glyphs
        .iter()
        .map(|g| {
            if g.shape.w > area.w || g.shape.h > area.h {
                return Vec::new();
            }
            (0..=area.w - g.shape.w)
                .map(|x| (0..=area.h - g.shape.h).map(|y| glyph_ncc(&area, x, y, g)).fold(-1.0, f32::max))
                .collect()
        })
        .collect();
    // The best glyph whose right edge falls in lo..=hi (cells).
    let best_ending_in = |lo: i32, hi: i32| -> Option<(usize, i32, f32)> {
        let mut best: Option<(usize, i32, f32)> = None;
        for (gi, g) in glyphs.iter().enumerate() {
            for edge in lo..=hi {
                let x = edge - g.shape.w as i32;
                if x < 0 || x as usize >= column_scores[gi].len() {
                    continue;
                }
                let s = column_scores[gi][x as usize];
                if best.map_or(true, |b| s > b.2) {
                    best = Some((gi, x, s));
                }
            }
        }
        best.filter(|b| b.2 >= DIGIT_MIN)
    };
    let (gi, mut left, mut weakest) = best_ending_in(ONES_RIGHT_EDGE - ONES_SLACK, ONES_RIGHT_EDGE + ONES_SLACK)?;
    let mut value = glyphs[gi].digit as u16;
    let mut place = 10;
    while place <= 100 {
        match best_ending_in(left + NEXT_OVERLAP.0, left + NEXT_OVERLAP.1) {
            Some((gi, x, s)) => {
                value += glyphs[gi].digit as u16 * place;
                weakest = weakest.min(s);
                left = x;
                place *= 10;
            }
            None => break,
        }
    }
    Some(PercentReading { value, score: weakest })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::{FRAME_H, FRAME_W};

    /// Made-up digit shapes on a 5x7 grid, drawn 4 pixels per cell with a
    /// 3-pixel outline: enough to test the placing logic.
    const SHAPES: [(u8, [&str; 7]); 3] = [
        (1, ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."]),
        (4, ["#..#.", "#..#.", "#..#.", "#####", "...#.", "...#.", "...#."]),
        (7, ["#####", "....#", "...#.", "..#..", "..#..", ".#...", ".#..."]),
    ];

    fn body(shape: &[&str; 7], x: i32, y: i32) -> bool {
        x >= 0 && y >= 0 && x < 20 && y < 28 && shape[(y / 4) as usize].as_bytes()[(x / 4) as usize] == b'#'
    }

    fn near_body(shape: &[&str; 7], x: i32, y: i32) -> bool {
        (-3..=3).any(|dy| (-3..=3).any(|dx| body(shape, x + dx, y + dy)))
    }

    fn glyph(digit: u8, shape: &[&str; 7]) -> Glyph {
        let (w, h) = (26usize, 34usize);
        let mut img = Rgba { w, h, px: vec![0u8; w * h * 4] };
        for y in 0..h as i32 {
            for x in 0..w as i32 {
                let i = (y as usize * w + x as usize) * 4;
                if body(shape, x - 3, y - 3) {
                    img.px[i..i + 4].copy_from_slice(&[255, 255, 255, 255]);
                } else if near_body(shape, x - 3, y - 3) {
                    img.px[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
                }
            }
        }
        Glyph::from_rgba(digit, &img)
    }

    /// Draw digits right-aligned as the game does, in an orange that is not
    /// the template's white, over a mid-grey stage.
    fn draw_number(buf: &mut [u8], right_end: i32, digits: &[u8]) {
        let mut right = right_end - SEARCH_LEFT_OF_END + ONES_RIGHT_EDGE * 2 - 3;
        for d in digits.iter().rev() {
            let shape = &SHAPES.iter().find(|s| s.0 == *d).unwrap().1;
            let x0 = right - 20;
            for y in -3..31 {
                for x in -3..23 {
                    let i = ((604 + y) as usize * FRAME_W + (x0 + x) as usize) * 3;
                    if body(shape, x, y) {
                        buf[i..i + 3].copy_from_slice(&[250, 140, 20]);
                    } else if near_body(shape, x, y) {
                        buf[i..i + 3].copy_from_slice(&[25, 10, 10]);
                    }
                }
            }
            right = x0 - 2;
        }
    }

    #[test]
    fn numbers_of_one_two_and_three_digits_are_read() {
        let glyphs: Vec<Glyph> = SHAPES.iter().map(|(d, s)| glyph(*d, s)).collect();
        for digits in [vec![7u8], vec![4, 1], vec![1, 4, 7], vec![1, 1, 1]] {
            let mut buf = vec![110u8; FRAME_W * FRAME_H * 3];
            draw_number(&mut buf, 479, &digits);
            let want = digits.iter().fold(0u16, |n, d| n * 10 + *d as u16);
            let read = read_percent(&Frame::new(FRAME_W, FRAME_H, &buf), 479, &glyphs);
            assert_eq!(read.map(|r| r.value), Some(want), "digits {digits:?}");
        }
    }

    #[test]
    fn an_empty_meter_reads_nothing() {
        let glyphs: Vec<Glyph> = SHAPES.iter().map(|(d, s)| glyph(*d, s)).collect();
        let buf = vec![110u8; FRAME_W * FRAME_H * 3];
        assert_eq!(read_percent(&Frame::new(FRAME_W, FRAME_H, &buf), 479, &glyphs), None);
    }
}
