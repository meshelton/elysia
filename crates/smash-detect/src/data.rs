//! The reference pictures and sounds, loaded from a directory at start-up.
//! Nothing is fetched from anywhere.
//!
//! ```text
//! data/
//!   sounds/countdown.json, game.json   built by `smash-detect learn-sound`
//!   splash/game.png, go.png            the "GAME!" and "GO!" splashes
//!   screens/lobby-bar.png              the arena lobby's top bar
//!   places/1.png, 2.png, 3.png         placement digits of the results screen
//!   names/<nickname>.png               a name plate per known nickname
//!   characters/<character>~<note>.png  a HUD portrait per character and costume
//!   digits/<0-9>~<note>.png            the shapes of the damage number's digits
//! ```
//!
//! Adding a character, costume or nickname is dropping a PNG into the right
//! folder (cut with `smash-detect cut`). A file's label is its name up to the
//! first `~`; what follows is a free note, so one label can have several
//! pictures. Transparent pixels are ignored when comparing.

use crate::hud::{whiteness, PORTRAIT_SHRINK};
use crate::image::{read_png, Frame, Rect, Rgba, Template};
use crate::percent::Glyph;
use crate::sound::SoundTemplate;
use std::path::{Path, PathBuf};

/// Splashes and the lobby bar are compared at an eighth of their size,
/// placement digits at a quarter.
pub const SPLASH_SHRINK: usize = 8;
pub const PLACE_SHRINK: usize = 4;

pub struct Data {
    pub countdown: Option<SoundTemplate>,
    pub game: Option<SoundTemplate>,
    pub game_splash: Vec<Template>,
    pub go_splash: Vec<Template>,
    pub lobby_bar: Vec<Template>,
    pub places: Vec<Template>,
    pub names: Vec<Template>,
    pub characters: Vec<Template>,
    pub digits: Vec<Glyph>,
}

/// The data directory: `$SMASH_DETECT_DATA`, or `data/` beside the crate's
/// sources (where it lives in the repository).
pub fn default_dir() -> PathBuf {
    match std::env::var_os("SMASH_DETECT_DATA") {
        Some(dir) => PathBuf::from(dir),
        None => Path::new(env!("CARGO_MANIFEST_DIR")).join("data"),
    }
}

fn label_of(path: &Path) -> String {
    let stem = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let stem = stem.strip_suffix(".png").unwrap_or(stem);
    stem.split('~').next().unwrap_or(stem).to_string()
}

/// Every PNG in `dir` (sorted by name, so results do not depend on the file
/// system's order). A missing directory is an empty list.
fn pngs(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = match std::fs::read_dir(dir) {
        Ok(entries) => entries
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().map_or(false, |e| e == "png"))
            .collect(),
        Err(_) => Vec::new(),
    };
    files.sort();
    files
}

fn load_templates(dir: &Path, shrink: usize) -> Result<Vec<Template>, String> {
    pngs(dir)
        .iter()
        .map(|p| Ok(Template::from_rgba(&label_of(p), &read_png(p)?, shrink)))
        .collect()
}

/// A name template: the plate's picture turned into "how white", all of it
/// counting.
pub fn name_template(label: &str, img: &Rgba) -> Template {
    let mut rgb = vec![0u8; img.w * img.h * 3];
    for i in 0..img.w * img.h {
        rgb[i * 3..i * 3 + 3].copy_from_slice(&img.px[i * 4..i * 4 + 3]);
    }
    let patch = whiteness(&Frame::new(img.w, img.h, &rgb), Rect::new(0, 0, img.w as i32, img.h as i32));
    Template { label: label.to_string(), mask: vec![true; patch.w * patch.h], patch }
}

fn load_sound(path: &Path) -> Result<Option<SoundTemplate>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    serde_json::from_str(&text).map(Some).map_err(|e| format!("{}: {e}", path.display()))
}

impl Data {
    pub fn load(dir: &Path) -> Result<Data, String> {
        let names = pngs(&dir.join("names"))
            .iter()
            .map(|p| Ok(name_template(&label_of(p), &read_png(p)?)))
            .collect::<Result<Vec<_>, String>>()?;
        Ok(Data {
            countdown: load_sound(&dir.join("sounds/countdown.json"))?,
            game: load_sound(&dir.join("sounds/game.json"))?,
            game_splash: load_templates(&dir.join("splash"), SPLASH_SHRINK)?
                .into_iter()
                .filter(|t| t.label == "game")
                .collect(),
            go_splash: load_templates(&dir.join("splash"), SPLASH_SHRINK)?
                .into_iter()
                .filter(|t| t.label == "go")
                .collect(),
            lobby_bar: load_templates(&dir.join("screens"), SPLASH_SHRINK)?
                .into_iter()
                .filter(|t| t.label == "lobby-bar")
                .collect(),
            places: load_templates(&dir.join("places"), PLACE_SHRINK)?,
            names,
            characters: load_templates(&dir.join("characters"), PORTRAIT_SHRINK)?,
            digits: pngs(&dir.join("digits"))
                .iter()
                .map(|p| {
                    let digit = label_of(p).parse::<u8>().map_err(|_| format!("{}: not a digit", p.display()))?;
                    Ok(Glyph::from_rgba(digit, &read_png(p)?))
                })
                .collect::<Result<Vec<_>, String>>()?,
        })
    }

    /// Keep only the name templates of the given nicknames.
    pub fn keep_names(&mut self, wanted: &[String]) {
        self.names.retain(|t| wanted.iter().any(|w| *w == t.label));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_stop_at_the_tilde_and_keep_dots() {
        assert_eq!(label_of(Path::new("x/little-mac~green.png")), "little-mac");
        assert_eq!(label_of(Path::new("x/pprct..png")), "pprct.");
        assert_eq!(label_of(Path::new("x/1.png")), "1");
    }
}
