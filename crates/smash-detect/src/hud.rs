//! Reading the in-game HUD: the damage meters along the bottom of the screen.
//!
//! Each function looks at one frame and nothing else.

use crate::image::{best_match, Frame, Patch, Rect, Template};
use crate::layout;
use serde::{Deserialize, Serialize};

/// The colour of the line under a damage meter. In a free-for-all these are
/// the port colours; in a team battle they are the team colours (the night
/// this was built from was played as teams of one: red, blue, green).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LineColour {
    Red,
    Blue,
    Yellow,
    Green,
}

/// Which line colour a pixel is, if any: it has to be coloured (not grey,
/// not dark) and its hue has to fall in one of four bands. The bars are low
/// on purpose: at 540p or a low bitrate the three-pixel line arrives washed
/// out (a blue of 104/124/164 was seen), and a stricter test lost the HUD on
/// a third of such frames. The line test around it (`read_line`) is what
/// keeps a merely colourful stage from passing.
fn pixel_colour(p: [u8; 3]) -> Option<LineColour> {
    let (r, g, b) = (p[0] as f32, p[1] as f32, p[2] as f32);
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let spread = max - min;
    if max < 95.0 || spread < 38.0 {
        return None;
    }
    let hue = if max == r {
        60.0 * (((g - b) / spread) % 6.0)
    } else if max == g {
        60.0 * ((b - r) / spread + 2.0)
    } else {
        60.0 * ((r - g) / spread + 4.0)
    };
    let hue = if hue < 0.0 { hue + 360.0 } else { hue };
    match hue {
        h if !(20.0..335.0).contains(&h) => Some(LineColour::Red),
        h if (38.0..72.0).contains(&h) => Some(LineColour::Yellow),
        h if (95.0..170.0).contains(&h) => Some(LineColour::Green),
        h if (195.0..250.0).contains(&h) => Some(LineColour::Blue),
        _ => None,
    }
}

/// Is this pixel the colour of the diamond a portrait sits on, for a meter
/// whose line has this colour? Much narrower than `pixel_colour`: the
/// diamond is one flat, strong colour (measured on the footage: red about
/// 215/35/50, blue 10/115/210, green 32/160/72, each with a little shading),
/// and a character's own reds, blues and greens should not be caught.
/// Yellow was never seen and falls back to the hue band.
pub fn is_diamond(p: [u8; 3], colour: LineColour) -> bool {
    let (r, g, b) = (p[0], p[1], p[2]);
    match colour {
        LineColour::Red => (165..=250).contains(&r) && g <= 65 && (10..=80).contains(&b),
        LineColour::Blue => r <= 50 && (90..=140).contains(&g) && (180..=245).contains(&b),
        LineColour::Green => r <= 65 && (125..=185).contains(&g) && (45..=95).contains(&b),
        LineColour::Yellow => pixel_colour(p) == Some(LineColour::Yellow),
    }
}

/// Is there a meter's coloured line ending at `right_end`? Returns the colour
/// and the share of the line's columns that show it (0..1).
///
/// A column shows the line when at least two of the line's three rows have
/// the colour and the name plate a few rows below does not (the plate is
/// dark; without this a green field behind the HUD would read as a green
/// line). Nothing is asked of the rows above: the stage is there, and a
/// green line over green grass is still a line.
pub fn read_line(frame: &Frame, right_end: i32) -> Option<(LineColour, f32)> {
    let x0 = right_end - layout::LINE_LEFT_OF_END;
    let mut n = [0usize; 4];
    for x in x0..x0 + layout::LINE_LENGTH {
        let mut votes = [0u8; 4];
        for dy in -1..=1 {
            if let Some(c) = pixel_colour(frame.px(x, layout::LINE_Y + dy)) {
                votes[c as usize] += 1;
            }
        }
        let Some(c) = (0..4).find(|&c| votes[c] >= 2) else { continue };
        let on_plate = |dy: i32| pixel_colour(frame.px(x, layout::LINE_Y + dy)).map(|p| p as usize) == Some(c);
        if !on_plate(5) && !on_plate(8) {
            n[c] += 1;
        }
    }
    let all = [LineColour::Red, LineColour::Blue, LineColour::Yellow, LineColour::Green];
    let best = (0..4).max_by_key(|&i| n[i]).unwrap();
    let share = n[best] as f32 / layout::LINE_LENGTH as f32;
    if share >= LINE_MIN_SHARE {
        Some((all[best], share))
    } else {
        None
    }
}

/// A line needs this share of its columns.
pub const LINE_MIN_SHARE: f32 = 0.7;

/// The meters' lines found in a frame.
#[derive(Clone, Debug, PartialEq)]
pub struct HudLines {
    /// How many damage meters the layout has (2 or 3).
    pub players: usize,
    /// The line's colour and share for each meter, left to right; `None`
    /// where this frame shows no line (something bright passing behind it).
    pub lines: Vec<Option<(LineColour, f32)>>,
}

/// Is the in-game HUD on screen, and with how many meters? A layout counts
/// when all its lines are there, or all but one in a three-meter layout.
/// Two-meter and three-meter layouts put their lines in different places, so
/// at most one can match.
pub fn read_hud_lines(frame: &Frame) -> Option<HudLines> {
    let mut best: Option<(usize, HudLines)> = None;
    for players in [2usize, 3] {
        let ends = layout::line_right_ends(players).unwrap();
        let lines: Vec<_> = ends.iter().map(|&e| read_line(frame, e)).collect();
        let found = lines.iter().filter(|l| l.is_some()).count();
        let needed = if players == 2 { 2 } else { 2 };
        if found >= needed && best.as_ref().map_or(true, |(f, _)| found > *f) {
            best = Some((found, HudLines { players, lines }));
        }
    }
    best.map(|(_, h)| h)
}

/// A one-channel picture of how white each pixel is (0 or more, up to 255):
/// name text is white on a dark, see-through plate. Stored as a three-channel
/// patch so it can go through the same matcher.
pub fn whiteness(frame: &Frame, rect: Rect) -> Patch {
    let (w, h) = (rect.w as usize, rect.h as usize);
    let mut v = vec![0f32; w * h * 3];
    for y in 0..h {
        for x in 0..w {
            let p = frame.px(rect.x + x as i32, rect.y + y as i32);
            let min = p[0].min(p[1]).min(p[2]) as f32;
            let white = ((min - 110.0) / 100.0).clamp(0.0, 1.0) * 255.0;
            let i = (y * w + x) * 3;
            v[i] = white;
            v[i + 1] = white;
            v[i + 2] = white;
        }
    }
    Patch { w, h, v }
}

/// The best and second-best label among `templates` for a patch.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Guess {
    pub label: String,
    /// The match, -1..1.
    pub score: f32,
    /// The best match of any *other* label: a guess is only worth much when
    /// it clearly beats this.
    pub runner_up: f32,
}

/// Compare a patch with every template; several templates may share a label
/// (costumes of one character), and the label's score is its best template's.
pub fn guess(patch: &Patch, templates: &[Template]) -> Option<Guess> {
    let mut scores: Vec<(&str, f32)> = Vec::new();
    for t in templates {
        let s = best_match(patch, t);
        match scores.iter_mut().find(|(l, _)| *l == t.label) {
            Some(entry) => entry.1 = entry.1.max(s),
            None => scores.push((&t.label, s)),
        }
    }
    scores.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap());
    let first = scores.first()?;
    Some(Guess {
        label: first.0.to_string(),
        score: first.1,
        runner_up: scores.get(1).map_or(-1.0, |s| s.1),
    })
}

/// How far the name plate is searched around its usual place, in pixels.
pub const NAME_SEARCH: i32 = 2;

/// The name on a meter's plate, compared with the known names' templates.
pub fn read_name(frame: &Frame, right_end: i32, names: &[Template]) -> Option<Guess> {
    let r = layout::name_rect(right_end);
    let wide = Rect::new(r.x - NAME_SEARCH, r.y - NAME_SEARCH, r.w + 2 * NAME_SEARCH, r.h + 2 * NAME_SEARCH);
    guess(&whiteness(frame, wide), names)
}

/// Portraits are compared at half size.
pub const PORTRAIT_SHRINK: usize = 2;

/// The character portrait of a meter, compared with the portrait templates.
pub fn read_portrait(frame: &Frame, right_end: i32, portraits: &[Template]) -> Option<Guess> {
    let patch = Patch::from_frame(frame, layout::portrait_rect(right_end), PORTRAIT_SHRINK);
    guess(&patch, portraits)
}

/// The middle of a stock icon's place: 10x10 pixels, RGB. The icon is about
/// 15 pixels across; its middle is all icon, whatever the stage behind it.
///
/// `shift` moves the place by that many pixels: a meter shakes when its
/// player is hit, and its icons shake with it.
pub fn stock_patch(frame: &Frame, right_end: i32, i: usize, shift: (i32, i32)) -> Vec<f32> {
    let r = layout::stock_rect(right_end, i);
    let (x0, y0) = (r.x + 2 + shift.0, r.y + 2 + shift.1);
    let mut v = Vec::with_capacity(300);
    for y in y0..y0 + 10 {
        for x in x0..x0 + 10 {
            let p = frame.px(x, y);
            v.extend([p[0] as f32, p[1] as f32, p[2] as f32]);
        }
    }
    v
}

/// How far apart two stock patches are: the mean difference per colour
/// value, 0..255. Over the night measured, a place holding the icon stayed
/// under about 25 and an empty place was mostly above 45.
pub fn patch_distance(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| (x - y).abs()).sum::<f32>() / a.len() as f32
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::{FRAME_H, FRAME_W};

    fn blank() -> Vec<u8> {
        vec![40u8; FRAME_W * FRAME_H * 3]
    }

    fn draw(buf: &mut [u8], r: Rect, c: [u8; 3]) {
        for y in r.y..r.y + r.h {
            for x in r.x..r.x + r.w {
                let i = (y as usize * FRAME_W + x as usize) * 3;
                buf[i..i + 3].copy_from_slice(&c);
            }
        }
    }

    fn line(buf: &mut [u8], right_end: i32, c: [u8; 3]) {
        draw(buf, Rect::new(right_end - 108, 652, 108, 3), c);
    }

    #[test]
    fn diamonds_are_narrower_than_hue_bands() {
        assert!(is_diamond([216, 40, 56], LineColour::Red));
        assert!(is_diamond([8, 120, 216], LineColour::Blue));
        assert!(is_diamond([32, 160, 72], LineColour::Green));
        // A pink costume and a blue-grey coat are not diamond.
        assert!(!is_diamond([250, 180, 190], LineColour::Red));
        assert!(!is_diamond([60, 70, 110], LineColour::Blue));
        assert!(!is_diamond([216, 40, 56], LineColour::Blue));
    }

    #[test]
    fn hue_bands() {
        assert_eq!(pixel_colour([190, 64, 65]), Some(LineColour::Red));
        assert_eq!(pixel_colour([73, 132, 211]), Some(LineColour::Blue));
        assert_eq!(pixel_colour([67, 171, 100]), Some(LineColour::Green));
        assert_eq!(pixel_colour([230, 200, 40]), Some(LineColour::Yellow));
        assert_eq!(pixel_colour([200, 200, 200]), None);
        assert_eq!(pixel_colour([30, 20, 20]), None);
    }

    #[test]
    fn two_and_three_meter_layouts_are_told_apart() {
        let mut two = blank();
        line(&mut two, 479, [190, 64, 65]);
        line(&mut two, 951, [73, 132, 211]);
        let h = read_hud_lines(&Frame::new(FRAME_W, FRAME_H, &two)).unwrap();
        assert_eq!(h.players, 2);
        assert_eq!(h.lines[1].unwrap().0, LineColour::Blue);

        let mut three = blank();
        line(&mut three, 316, [190, 64, 65]);
        line(&mut three, 714, [73, 132, 211]);
        line(&mut three, 1113, [67, 171, 100]);
        let h = read_hud_lines(&Frame::new(FRAME_W, FRAME_H, &three)).unwrap();
        assert_eq!(h.players, 3);
        assert_eq!(h.lines[2].unwrap().0, LineColour::Green);

        assert_eq!(read_hud_lines(&Frame::new(FRAME_W, FRAME_H, &blank())), None);
    }

    #[test]
    fn a_coloured_wall_is_not_a_line() {
        let mut buf = blank();
        draw(&mut buf, Rect::new(0, 600, 1280, 100), [190, 64, 65]);
        assert_eq!(read_hud_lines(&Frame::new(FRAME_W, FRAME_H, &buf)), None);
    }

    #[test]
    fn a_green_line_over_grass_is_still_found() {
        let mut buf = blank();
        // Grass behind the whole HUD, the dark plate under each line.
        draw(&mut buf, Rect::new(0, 560, 1280, 92), [84, 198, 105]);
        for end in [316, 714, 1113] {
            draw(&mut buf, Rect::new(end - 114, 655, 114, 16), [30, 60, 35]);
        }
        line(&mut buf, 316, [190, 64, 65]);
        line(&mut buf, 714, [73, 132, 211]);
        line(&mut buf, 1113, [67, 171, 100]);
        let h = read_hud_lines(&Frame::new(FRAME_W, FRAME_H, &buf)).unwrap();
        assert_eq!(h.players, 3);
        assert_eq!(h.lines[0].unwrap().0, LineColour::Red);
        assert_eq!(h.lines[2].unwrap().0, LineColour::Green);
    }

    #[test]
    fn a_line_shaken_by_one_pixel_is_still_found() {
        let mut buf = blank();
        draw(&mut buf, Rect::new(479 - 106, 653, 108, 3), [190, 64, 65]);
        draw(&mut buf, Rect::new(951 - 110, 651, 108, 3), [73, 132, 211]);
        assert_eq!(read_hud_lines(&Frame::new(FRAME_W, FRAME_H, &buf)).unwrap().players, 2);
    }

    #[test]
    fn stock_patches_are_close_to_themselves_and_far_from_the_stage() {
        let mut buf = blank();
        let icon = layout::stock_rect(479, 0);
        draw(&mut buf, icon, [200, 40, 40]);
        let f = Frame::new(FRAME_W, FRAME_H, &buf);
        let (a, b) = (stock_patch(&f, 479, 0, (0, 0)), stock_patch(&f, 479, 1, (0, 0)));
        assert!(patch_distance(&a, &a) < 1.0);
        assert!(patch_distance(&a, &b) > 45.0);
    }
}
