//! Small picture helpers: a borrowed RGB frame, rectangles, shrunken patches,
//! and the one comparison everything else is built on (masked correlation).

use std::fs::File;
use std::io::{BufReader, BufWriter};
use std::path::Path;

/// The size every frame is brought to before it is read. All positions in
/// `layout.rs` are in this frame.
pub const FRAME_W: usize = 1280;
pub const FRAME_H: usize = 720;

/// One decoded picture, 8-bit RGB, row by row.
#[derive(Clone, Copy)]
pub struct Frame<'a> {
    pub w: usize,
    pub h: usize,
    pub rgb: &'a [u8],
}

impl<'a> Frame<'a> {
    pub fn new(w: usize, h: usize, rgb: &'a [u8]) -> Self {
        assert_eq!(rgb.len(), w * h * 3, "frame buffer has the wrong size");
        Frame { w, h, rgb }
    }

    /// The pixel at (x, y); positions outside the frame read as black.
    #[inline]
    pub fn px(&self, x: i32, y: i32) -> [u8; 3] {
        if x < 0 || y < 0 || x as usize >= self.w || y as usize >= self.h {
            return [0, 0, 0];
        }
        let i = (y as usize * self.w + x as usize) * 3;
        [self.rgb[i], self.rgb[i + 1], self.rgb[i + 2]]
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl Rect {
    pub const fn new(x: i32, y: i32, w: i32, h: i32) -> Self {
        Rect { x, y, w, h }
    }
}

/// A region shrunk by averaging blocks of `factor` x `factor` pixels.
/// Values are 0..255, three per cell (RGB).
#[derive(Clone, Debug)]
pub struct Patch {
    pub w: usize,
    pub h: usize,
    pub v: Vec<f32>,
}

impl Patch {
    /// Shrink `rect` of `frame`. The rectangle's size is rounded down to a
    /// whole number of blocks.
    pub fn from_frame(frame: &Frame, rect: Rect, factor: usize) -> Patch {
        let w = rect.w as usize / factor;
        let h = rect.h as usize / factor;
        let mut v = vec![0f32; w * h * 3];
        let area = (factor * factor) as f32;
        for cy in 0..h {
            for cx in 0..w {
                let mut s = [0u32; 3];
                for dy in 0..factor {
                    for dx in 0..factor {
                        let p = frame.px(
                            rect.x + (cx * factor + dx) as i32,
                            rect.y + (cy * factor + dy) as i32,
                        );
                        s[0] += p[0] as u32;
                        s[1] += p[1] as u32;
                        s[2] += p[2] as u32;
                    }
                }
                let i = (cy * w + cx) * 3;
                v[i] = s[0] as f32 / area;
                v[i + 1] = s[1] as f32 / area;
                v[i + 2] = s[2] as f32 / area;
            }
        }
        Patch { w, h, v }
    }
}

/// A picture to look for: a patch plus which of its cells count.
/// Cells that changed from frame to frame when the template was cut (the game
/// behind a portrait, say) are switched off in the mask.
#[derive(Clone, Debug)]
pub struct Template {
    pub label: String,
    pub patch: Patch,
    pub mask: Vec<bool>,
}

/// How alike two same-sized patches are over the template's mask: 1 is
/// identical up to brightness and contrast, 0 is unrelated, -1 is inverted.
/// Colour counts: one mean is taken over all three channels together.
pub fn masked_ncc(a: &Patch, ax: usize, ay: usize, t: &Template) -> f32 {
    let tp = &t.patch;
    debug_assert!(ax + tp.w <= a.w && ay + tp.h <= a.h);
    let (mut sa, mut st, mut n) = (0f64, 0f64, 0f64);
    for y in 0..tp.h {
        for x in 0..tp.w {
            if !t.mask[y * tp.w + x] {
                continue;
            }
            let ia = ((ay + y) * a.w + ax + x) * 3;
            let it = (y * tp.w + x) * 3;
            for c in 0..3 {
                sa += a.v[ia + c] as f64;
                st += tp.v[it + c] as f64;
            }
            n += 3.0;
        }
    }
    if n == 0.0 {
        return 0.0;
    }
    let (ma, mt) = (sa / n, st / n);
    let (mut num, mut da, mut dt) = (0f64, 0f64, 0f64);
    for y in 0..tp.h {
        for x in 0..tp.w {
            if !t.mask[y * tp.w + x] {
                continue;
            }
            let ia = ((ay + y) * a.w + ax + x) * 3;
            let it = (y * tp.w + x) * 3;
            for c in 0..3 {
                let p = a.v[ia + c] as f64 - ma;
                let q = tp.v[it + c] as f64 - mt;
                num += p * q;
                da += p * p;
                dt += q * q;
            }
        }
    }
    // A flat patch (one colour) matches nothing.
    if da < 1e-6 * n || dt < 1e-6 * n {
        return 0.0;
    }
    (num / (da.sqrt() * dt.sqrt())) as f32
}

/// The best `masked_ncc` of the template anywhere inside `a` (which is the
/// same size as the template or a little larger, to allow for a shaking HUD).
pub fn best_match(a: &Patch, t: &Template) -> f32 {
    let mut best = -1f32;
    if a.w < t.patch.w || a.h < t.patch.h {
        return 0.0;
    }
    for ay in 0..=(a.h - t.patch.h) {
        for ax in 0..=(a.w - t.patch.w) {
            best = best.max(masked_ncc(a, ax, ay, t));
        }
    }
    best
}

/// An RGBA picture in memory (templates on disk are PNGs).
pub struct Rgba {
    pub w: usize,
    pub h: usize,
    pub px: Vec<u8>,
}

pub fn read_png(path: &Path) -> Result<Rgba, String> {
    let file = File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut decoder = png::Decoder::new(BufReader::new(file));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(|e| format!("{}: {e}", path.display()))?;
    let size = reader
        .output_buffer_size()
        .ok_or_else(|| format!("{}: picture too large", path.display()))?;
    let mut buf = vec![0u8; size];
    let info = reader.next_frame(&mut buf).map_err(|e| format!("{}: {e}", path.display()))?;
    let (w, h) = (info.width as usize, info.height as usize);
    let n = w * h;
    let mut px = vec![255u8; n * 4];
    match info.color_type {
        png::ColorType::Rgba => px.copy_from_slice(&buf[..n * 4]),
        png::ColorType::Rgb => {
            for i in 0..n {
                px[i * 4..i * 4 + 3].copy_from_slice(&buf[i * 3..i * 3 + 3]);
            }
        }
        png::ColorType::Grayscale => {
            for i in 0..n {
                px[i * 4..i * 4 + 3].fill(buf[i]);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for i in 0..n {
                px[i * 4..i * 4 + 3].fill(buf[i * 2]);
                px[i * 4 + 3] = buf[i * 2 + 1];
            }
        }
        other => return Err(format!("{}: unsupported PNG colour type {other:?}", path.display())),
    }
    Ok(Rgba { w, h, px })
}

pub fn write_png(path: &Path, img: &Rgba) -> Result<(), String> {
    let file = File::create(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut enc = png::Encoder::new(BufWriter::new(file), img.w as u32, img.h as u32);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    let mut writer = enc.write_header().map_err(|e| e.to_string())?;
    writer.write_image_data(&img.px).map_err(|e| e.to_string())?;
    Ok(())
}

impl Template {
    /// Build a template from a picture cut at full size. Transparent pixels
    /// (alpha under 128) do not count; a shrunken cell counts when at least
    /// half of its pixels do.
    pub fn from_rgba(label: &str, img: &Rgba, factor: usize) -> Template {
        let mut rgb = vec![0u8; img.w * img.h * 3];
        for i in 0..img.w * img.h {
            rgb[i * 3..i * 3 + 3].copy_from_slice(&img.px[i * 4..i * 4 + 3]);
        }
        let frame = Frame::new(img.w, img.h, &rgb);
        let patch = Patch::from_frame(&frame, Rect::new(0, 0, img.w as i32, img.h as i32), factor);
        let mut mask = vec![false; patch.w * patch.h];
        for cy in 0..patch.h {
            for cx in 0..patch.w {
                let mut on = 0;
                for dy in 0..factor {
                    for dx in 0..factor {
                        let i = (cy * factor + dy) * img.w + cx * factor + dx;
                        if img.px[i * 4 + 3] >= 128 {
                            on += 1;
                        }
                    }
                }
                mask[cy * patch.w + cx] = on * 2 >= factor * factor;
            }
        }
        Template { label: label.to_string(), patch, mask }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn noise(w: usize, h: usize, seed: u32) -> Vec<u8> {
        let mut s = seed;
        (0..w * h * 3)
            .map(|_| {
                s = s.wrapping_mul(1664525).wrapping_add(1013904223);
                (s >> 24) as u8
            })
            .collect()
    }

    #[test]
    fn a_patch_matches_itself_and_not_noise() {
        let a = noise(32, 32, 1);
        let b = noise(32, 32, 2);
        let fa = Frame::new(32, 32, &a);
        let fb = Frame::new(32, 32, &b);
        let r = Rect::new(0, 0, 32, 32);
        let pa = Patch::from_frame(&fa, r, 2);
        let pb = Patch::from_frame(&fb, r, 2);
        let t = Template { label: "a".into(), mask: vec![true; pa.w * pa.h], patch: pa.clone() };
        assert!(masked_ncc(&pa, 0, 0, &t) > 0.999);
        assert!(masked_ncc(&pb, 0, 0, &t).abs() < 0.3);
    }

    #[test]
    fn brightness_and_contrast_do_not_matter() {
        let a = noise(16, 16, 3);
        let dim: Vec<u8> = a.iter().map(|&v| v / 2 + 20).collect();
        let r = Rect::new(0, 0, 16, 16);
        let pa = Patch::from_frame(&Frame::new(16, 16, &a), r, 1);
        let pd = Patch::from_frame(&Frame::new(16, 16, &dim), r, 1);
        let t = Template { label: "a".into(), mask: vec![true; pa.w * pa.h], patch: pa };
        assert!(masked_ncc(&pd, 0, 0, &t) > 0.99);
    }

    #[test]
    fn best_match_finds_a_shifted_template() {
        let a = noise(40, 40, 4);
        let fa = Frame::new(40, 40, &a);
        let whole = Patch::from_frame(&fa, Rect::new(0, 0, 40, 40), 1);
        let part = Patch::from_frame(&fa, Rect::new(3, 2, 30, 30), 1);
        let t = Template { label: "p".into(), mask: vec![true; part.w * part.h], patch: part };
        assert!(best_match(&whole, &t) > 0.999);
        assert!(masked_ncc(&whole, 0, 0, &t) < 0.5);
    }
}
