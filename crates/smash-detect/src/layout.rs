//! Where things are on the screen.
//!
//! Every position is in a 1280x720 frame of the capture this was measured on
//! (night of 2026-11-30): the game's picture sits inside a thin black border,
//! at x 24..1252 and y 14..703. A recording with a different border has to be
//! brought to this frame first (the CLI's `--picture` option).
//!
//! Measured for two and three players. With four or more the game moves and
//! shrinks the damage meters; there was no such footage, so those layouts are
//! not here and such a game reads as "no HUD".

use crate::image::Rect;

/// Under every damage meter is a thin line in the player's colour, with the
/// player's name on a dark plate below it. The meters are placed by the right
/// end of that line; everything else in a meter is relative to it.
pub const LINE_RIGHT_ENDS_2: [i32; 2] = [479, 951];
pub const LINE_RIGHT_ENDS_3: [i32; 3] = [316, 714, 1113];

/// The coloured line: three rows tall, about 108 wide.
pub const LINE_Y: i32 = 653;
pub const LINE_LEFT_OF_END: i32 = 104;
pub const LINE_LENGTH: i32 = 100;

/// The line's right end for every meter of a layout with `players` meters.
pub fn line_right_ends(players: usize) -> Option<&'static [i32]> {
    match players {
        2 => Some(&LINE_RIGHT_ENDS_2),
        3 => Some(&LINE_RIGHT_ENDS_3),
        _ => None,
    }
}

/// The name plate under the line.
pub fn name_rect(line_right_end: i32) -> Rect {
    Rect::new(line_right_end - 114, 656, 114, 15)
}

/// The character's portrait, left of the damage number.
pub fn portrait_rect(line_right_end: i32) -> Rect {
    Rect::new(line_right_end - 206, 588, 96, 96)
}

/// How many stock icons are looked for. The night's rule was three stocks;
/// with more than about five the game shows a number instead of icons.
pub const MAX_STOCK_ICONS: usize = 3;
pub const STOCK_ICON_SIZE: i32 = 14;

/// The `i`th stock icon (0 = leftmost), below the portrait's right corner.
/// Icons are 16.6 pixels apart.
pub fn stock_rect(line_right_end: i32, i: usize) -> Rect {
    let x = line_right_end as f32 - 150.0 + 16.6 * i as f32;
    Rect::new(x.round() as i32, 677, STOCK_ICON_SIZE, STOCK_ICON_SIZE)
}

/// The big damage number (whole part and the small decimal).
pub fn percent_rect(line_right_end: i32) -> Rect {
    Rect::new(line_right_end - 130, 594, 126, 56)
}

/// The "GAME!" and "GO!" splashes.
pub const GAME_SPLASH: Rect = Rect::new(256, 196, 768, 192);
pub const GO_SPLASH: Rect = Rect::new(336, 112, 736, 256);

/// The arena lobby's top bar (rule text, sound and player icons).
pub const LOBBY_BAR: Rect = Rect::new(160, 16, 1088, 48);

/// The results screen has one panel per player, left to right in port order,
/// with the placement digit at the top right of each. The digit's box, by
/// number of players and panel.
pub const PLACE_BOX_W: i32 = 124;
pub const PLACE_BOX_H: i32 = 148;
pub const PLACE_MARGIN: i32 = 8;
pub fn place_rects(players: usize) -> Option<Vec<Rect>> {
    let lefts: &[i32] = match players {
        2 => &[438, 943],
        3 => &[290, 690, 1090],
        _ => return None,
    };
    Some(lefts.iter().map(|&x| Rect::new(x, 12, PLACE_BOX_W, PLACE_BOX_H)).collect())
}

/// A region by name, for the template-cutting tool:
/// `game-splash`, `go-splash`, `lobby-bar`, `name:<players>:<slot>`,
/// `portrait:<players>:<slot>`, `stock:<players>:<slot>:<i>`,
/// `percent:<players>:<slot>`, `place:<players>:<panel>`, or `x,y,w,h`.
pub fn named_rect(name: &str) -> Result<Rect, String> {
    let parts: Vec<&str> = name.split(':').collect();
    let num = |i: usize| -> Result<usize, String> {
        parts
            .get(i)
            .and_then(|s| s.parse::<usize>().ok())
            .ok_or_else(|| format!("region '{name}': expected a number in position {i}"))
    };
    let end = |players: usize, slot: usize| -> Result<i32, String> {
        line_right_ends(players)
            .and_then(|e| e.get(slot).copied())
            .ok_or_else(|| format!("region '{name}': no slot {slot} in a {players}-player layout"))
    };
    match parts[0] {
        "game-splash" => Ok(GAME_SPLASH),
        "go-splash" => Ok(GO_SPLASH),
        "lobby-bar" => Ok(LOBBY_BAR),
        "name" => Ok(name_rect(end(num(1)?, num(2)?)?)),
        "portrait" => Ok(portrait_rect(end(num(1)?, num(2)?)?)),
        "percent" => Ok(percent_rect(end(num(1)?, num(2)?)?)),
        "stock" => Ok(stock_rect(end(num(1)?, num(2)?)?, num(3)?)),
        "place" => place_rects(num(1)?)
            .and_then(|r| r.get(num(2).ok()?).copied())
            .ok_or_else(|| format!("region '{name}': no such panel")),
        // The digit itself, for cutting a template: the box less a margin of
        // `PLACE_MARGIN` on every side (the digit is then searched for
        // anywhere in the box).
        "place-digit" => place_rects(num(1)?)
            .and_then(|r| r.get(num(2).ok()?).copied())
            .map(|r| Rect::new(r.x + PLACE_MARGIN, r.y + PLACE_MARGIN, r.w - 2 * PLACE_MARGIN, r.h - 2 * PLACE_MARGIN))
            .ok_or_else(|| format!("region '{name}': no such panel")),
        _ => {
            let n: Vec<i32> = name.split(',').filter_map(|s| s.trim().parse().ok()).collect();
            if n.len() == 4 {
                Ok(Rect::new(n[0], n[1], n[2], n[3]))
            } else {
                Err(format!("unknown region '{name}'"))
            }
        }
    }
}
