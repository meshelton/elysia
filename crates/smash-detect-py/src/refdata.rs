//! The reference data: the copy built into the module, plus an optional
//! folder of the caller's own pictures added on top.
//!
//! smash-detect loads its data from a folder (`Data::load`). The built-in
//! copy (see `build.rs`) is written once to
//! `<temp dir>/smash-detect-data/<digest>/` and loaded from there; a folder
//! that is already complete is reused. Another process writing the same
//! folder at the same time is harmless: each writes its own folder and moves
//! it into place, and the loser uses the winner's.

use smash_detect::data::Data;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

mod embedded {
    include!(concat!(env!("OUT_DIR"), "/refdata.rs"));
}

/// Marks a folder as completely written.
const COMPLETE: &str = ".complete";

/// The built-in data's folder, written out if it is not there yet.
pub fn builtin_dir() -> Result<PathBuf, String> {
    let root = std::env::temp_dir().join("smash-detect-data");
    let dir = root.join(embedded::DIGEST);
    if dir.join(COMPLETE).exists() {
        return Ok(dir);
    }
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let partial = root.join(format!("{}.partial-{}-{nanos}", embedded::DIGEST, std::process::id()));
    let fail = |e: std::io::Error, what: &Path| format!("could not write the reference data to {}: {e}", what.display());
    for (name, bytes) in embedded::FILES {
        let path = partial.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| fail(e, &path))?;
        std::fs::write(&path, bytes).map_err(|e| fail(e, &path))?;
    }
    std::fs::write(partial.join(COMPLETE), b"").map_err(|e| fail(e, &partial))?;
    if std::fs::rename(&partial, &dir).is_err() {
        // Somebody else finished first (or an incomplete folder is in the
        // way, left by a process that died half way: replace it).
        let _ = std::fs::remove_dir_all(&partial);
        if !dir.join(COMPLETE).exists() {
            let _ = std::fs::remove_dir_all(&dir);
            return builtin_dir();
        }
    }
    Ok(dir)
}

/// The built-in data, with `extra` added on top: every picture in it counts
/// alongside the built-in ones (same folder layout as smash-detect's
/// `data/`, see its `src/data.rs`), and a sound fingerprint in it replaces
/// the built-in one.
pub fn load(extra: Option<&Path>) -> Result<Data, String> {
    let mut data = Data::load(&builtin_dir()?)?;
    if let Some(dir) = extra {
        if !dir.is_dir() {
            return Err(format!("extra reference folder {} does not exist", dir.display()));
        }
        let more = Data::load(dir)?;
        data.countdown = more.countdown.or(data.countdown);
        data.game = more.game.or(data.game);
        data.game_splash.extend(more.game_splash);
        data.go_splash.extend(more.go_splash);
        data.lobby_bar.extend(more.lobby_bar);
        data.places.extend(more.places);
        data.names.extend(more.names);
        data.characters.extend(more.characters);
        data.digits.extend(more.digits);
    }
    Ok(data)
}

/// The labels on file: (nicknames, characters), sorted, each once.
pub fn labels(data: &Data) -> (Vec<String>, Vec<String>) {
    let unique = |labels: Vec<String>| {
        let mut v = labels;
        v.sort();
        v.dedup();
        v
    };
    (
        unique(data.names.iter().map(|t| t.label.clone()).collect()),
        unique(data.characters.iter().map(|t| t.label.clone()).collect()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_builtin_data_loads_and_has_the_nights_players() {
        let data = load(None).unwrap();
        let (names, characters) = labels(&data);
        assert_eq!(names, ["pprct.", "shelly", "szunami"]);
        assert!(characters.contains(&"mr-game-and-watch".to_string()));
        assert!(data.countdown.is_some() && data.game.is_some());
        assert_eq!(data.digits.len(), 10);
    }

    #[test]
    fn an_extra_folder_adds_to_the_builtin_data() {
        let extra = std::env::temp_dir().join(format!("smash-detect-extra-test-{}", std::process::id()));
        let names = extra.join("names");
        std::fs::create_dir_all(&names).unwrap();
        // A copy of a built-in name plate under another name.
        std::fs::copy(builtin_dir().unwrap().join("names/shelly.png"), names.join("someone.png")).unwrap();
        let data = load(Some(&extra)).unwrap();
        assert!(labels(&data).0.contains(&"someone".to_string()));
        std::fs::remove_dir_all(&extra).unwrap();
        assert!(load(Some(&extra)).is_err());
    }
}
