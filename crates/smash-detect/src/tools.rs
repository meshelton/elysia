//! The tools that build the reference data from footage: cutting picture
//! templates and learning sound fingerprints. Both are re-runnable; the
//! commands that built what is in `data/` are listed in `data/build.sh`.

use crate::decode::{audio_fingerprint, Picture, Span, VideoFrames};
use crate::hud::{is_diamond, LineColour};
use crate::image::{write_png, Rect, Rgba, FRAME_H, FRAME_W};
use crate::percent::{brightness, GLYPH_BODY_MIN};
use crate::sound::{self, SoundTemplate, ROWS_PER_SECOND};
use std::path::Path;

/// Cut a template: the region's median over the given frames, with the
/// pixels that changed from frame to frame made transparent.
///
/// `times` are moments in the recording when the thing is on screen. A pixel
/// counts as steady when its values across the frames stay within `steady`
/// grey levels of the median on average. With a single frame everything is
/// steady.
///
/// `drop` also makes transparent every pixel that has the colour of that
/// player's diamond (`hud::is_diamond`). A portrait sits on a diamond in its
/// player's colour, which is steady all game but says nothing about the
/// character: a portrait cut on the red side would match worse on the blue.
pub fn cut(
    recording: &Path,
    picture: Picture,
    rect: Rect,
    times: &[f64],
    steady: f32,
    drop: Option<LineColour>,
    out: &Path,
) -> Result<(usize, usize), String> {
    let (w, h) = (rect.w as usize, rect.h as usize);
    let mut crops: Vec<Vec<u8>> = Vec::new();
    for &t in times {
        let span = Span { from: t, to: Some(t + 0.5), threads: 2, time_offset: 0.0 };
        let mut frames = VideoFrames::open(recording, &span, 30.0, picture)?;
        let (_, buf) = frames.next().ok_or_else(|| format!("no frame at {t}"))?;
        let mut crop = vec![0u8; w * h * 3];
        for y in 0..h {
            for x in 0..w {
                let (fx, fy) = (rect.x as usize + x, rect.y as usize + y);
                if fx < FRAME_W && fy < FRAME_H {
                    let i = (fy * FRAME_W + fx) * 3;
                    crop[(y * w + x) * 3..(y * w + x) * 3 + 3].copy_from_slice(&buf[i..i + 3]);
                }
            }
        }
        crops.push(crop);
    }
    let mut img = Rgba { w, h, px: vec![255u8; w * h * 4] };
    let mut kept = 0;
    for p in 0..w * h {
        let mut spread = 0f32;
        for c in 0..3 {
            let mut vals: Vec<u8> = crops.iter().map(|crop| crop[p * 3 + c]).collect();
            vals.sort_unstable();
            let median = vals[vals.len() / 2];
            img.px[p * 4 + c] = median;
            let dev = vals.iter().map(|&v| (v as f32 - median as f32).abs()).sum::<f32>() / vals.len() as f32;
            spread = spread.max(dev);
        }
        let dropped = drop.map_or(false, |c| is_diamond([img.px[p * 4], img.px[p * 4 + 1], img.px[p * 4 + 2]], c));
        if (crops.len() > 1 && spread > steady) || dropped {
            img.px[p * 4 + 3] = 0;
        } else {
            kept += 1;
        }
    }
    write_png(out, &img)?;
    Ok((kept, w * h))
}

/// Cut one digit of a damage number out of a single frame, as a shape:
/// the digit's bright body white, the dark outline around it black, the rest
/// transparent. The damage number changes colour with damage, so only its
/// shape can be matched.
///
/// `rect` has to hold exactly one whole digit (it may cut through the
/// outlines of its neighbours). The body is the largest connected patch of
/// bright pixels that does not touch the rectangle's edge; the outline is
/// whatever lies within `ring` pixels of the body.
pub fn cut_glyph(recording: &Path, picture: Picture, rect: Rect, at: f64, ring: i32, out: &Path) -> Result<(usize, usize), String> {
    let span = Span { from: at, to: Some(at + 0.5), threads: 2, time_offset: 0.0 };
    let mut frames = VideoFrames::open(recording, &span, 30.0, picture)?;
    let (_, buf) = frames.next().ok_or_else(|| format!("no frame at {at}"))?;
    let (w, h) = (rect.w as usize, rect.h as usize);
    let bright = |x: usize, y: usize| -> bool {
        let i = ((rect.y as usize + y) * FRAME_W + rect.x as usize + x) * 3;
        brightness([buf[i], buf[i + 1], buf[i + 2]]) >= GLYPH_BODY_MIN
    };
    // Label connected bright patches (4-neighbours) with a flood fill.
    let mut label = vec![0usize; w * h];
    let mut best: Option<(usize, usize)> = None; // (size, label)
    let mut next = 0;
    for start in 0..w * h {
        if label[start] != 0 || !bright(start % w, start / w) {
            continue;
        }
        next += 1;
        let (mut size, mut touches_edge) = (0, false);
        let mut stack = vec![start];
        label[start] = next;
        while let Some(p) = stack.pop() {
            let (x, y) = (p % w, p / w);
            size += 1;
            touches_edge |= x == 0 || y == 0 || x == w - 1 || y == h - 1;
            let mut visit = |q: usize| {
                if label[q] == 0 && bright(q % w, q / w) {
                    label[q] = next;
                    stack.push(q);
                }
            };
            if x > 0 {
                visit(p - 1);
            }
            if x + 1 < w {
                visit(p + 1);
            }
            if y > 0 {
                visit(p - w);
            }
            if y + 1 < h {
                visit(p + w);
            }
        }
        if !touches_edge && best.map_or(true, |b| size > b.0) {
            best = Some((size, next));
        }
    }
    let (_, body) = best.ok_or("no bright patch inside the rectangle")?;
    let xs: Vec<usize> = (0..w * h).filter(|&p| label[p] == body).map(|p| p % w).collect();
    let ys: Vec<usize> = (0..w * h).filter(|&p| label[p] == body).map(|p| p / w).collect();
    let (x0, x1) = (*xs.iter().min().unwrap() as i32, *xs.iter().max().unwrap() as i32);
    let (y0, y1) = (*ys.iter().min().unwrap() as i32, *ys.iter().max().unwrap() as i32);
    let (ow, oh) = ((x1 - x0 + 1 + 2 * ring) as usize, (y1 - y0 + 1 + 2 * ring) as usize);
    let is_body = |x: i32, y: i32| -> bool {
        x >= 0 && y >= 0 && (x as usize) < w && (y as usize) < h && label[y as usize * w + x as usize] == body
    };
    let mut img = Rgba { w: ow, h: oh, px: vec![0u8; ow * oh * 4] };
    for oy in 0..oh as i32 {
        for ox in 0..ow as i32 {
            let (x, y) = (x0 - ring + ox, y0 - ring + oy);
            let i = (oy as usize * ow + ox as usize) * 4;
            if is_body(x, y) {
                img.px[i..i + 4].copy_from_slice(&[255, 255, 255, 255]);
            } else if (-ring..=ring).any(|dy| (-ring..=ring).any(|dx| dx * dx + dy * dy <= ring * ring && is_body(x + dx, y + dy))) {
                img.px[i..i + 4].copy_from_slice(&[0, 0, 0, 255]);
            }
        }
    }
    write_png(out, &img)?;
    Ok((ow, oh))
}

pub struct LearnSound<'a> {
    pub name: &'a str,
    /// Roughly when the anchor moment ("GO!" or "GAME!") happens in each
    /// example; the first is taken as exact, the others are lined up with it.
    pub anchors: &'a [f64],
    /// The reference window starts this long before the anchor and is
    /// `length` seconds long.
    pub before: f32,
    pub length: f32,
    pub whiten_seconds: f32,
    pub threshold: f32,
    /// The share of the window's moments kept in the mask.
    pub keep: f32,
    pub source: &'a str,
}

/// Learn a sound reference from a recording and write it as JSON. Returns
/// each example's placed anchor time and its score against the result.
pub fn learn_sound(recording: &Path, opt: &LearnSound, out: &Path) -> Result<Vec<(f64, f32)>, String> {
    let span = Span { from: 0.0, to: None, threads: 2, time_offset: 0.0 };
    let raw = audio_fingerprint(recording, &span)?;
    let feat = sound::prepare(&raw, opt.whiten_seconds);
    let row = |seconds: f64| (seconds * ROWS_PER_SECOND as f64).round() as usize;
    let starts: Vec<usize> = opt.anchors.iter().map(|&a| row(a - opt.before as f64)).collect();
    let length = row(opt.length as f64);
    let learned = sound::learn(&feat, &starts, length, row(1.5), opt.keep);
    let template = SoundTemplate {
        name: opt.name.to_string(),
        examples: opt.anchors.len(),
        source: opt.source.to_string(),
        whiten_seconds: opt.whiten_seconds,
        anchor_seconds: opt.before,
        threshold: opt.threshold,
        mask: learned.mask,
        // Three decimals are plenty and keep the file small.
        rows: learned
            .rows
            .iter()
            .map(|r| r.iter().map(|v| (v * 1000.0).round() / 1000.0).collect())
            .collect(),
    };
    let scores = sound::match_scores(&feat, &template);
    let placed = learned
        .placed
        .iter()
        .map(|&s| (s as f64 / ROWS_PER_SECOND as f64 + opt.before as f64, scores[s]))
        .collect();
    let text = serde_json::to_string(&template).map_err(|e| e.to_string())?;
    std::fs::write(out, text).map_err(|e| format!("{}: {e}", out.display()))?;
    Ok(placed)
}
