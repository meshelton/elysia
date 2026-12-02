//! `smash-eval <footage dir>`: run the detector over a night and compare the
//! result with what is known of that night.
//!
//! The footage directory holds `game-preview.mp4` and the old site's
//! `session.json`. The night's by-eye readings are looked for in the crate's
//! `eval/` folder under the date the directory's name starts with.
//!
//! `smash-eval compare <original readings> <other readings> [--shift S]`
//! compares two readings files of the same footage (see
//! `eval/feed-quality.sh`).
//!
//! Options: `--observations FILE` compares saved observations instead of
//! running the detector; `--save FILE` keeps the observations of this run;
//! `--threads N`, `--fps N` as for `smash-detect`.

use serde_json::Value;
use smash_detect::args::Args;
use smash_detect::data::{self, Data};
use smash_detect::eval;
use smash_detect::machine::Observation;
use smash_detect::compare;
use smash_detect::pipeline::{load_readings, observe, read_recording, Options};
use std::io::Write;
use std::path::{Path, PathBuf};

fn read_json(path: &Path) -> Result<Value, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display()))
}

fn run() -> Result<(), String> {
    let args = Args::parse(std::env::args().skip(1), &[])?;
    if args.positional.first().map(|s| s.as_str()) == Some("compare") {
        args.only(&["shift"])?;
        let (Some(a), Some(b)) = (args.positional.get(1), args.positional.get(2)) else {
            return Err("usage: smash-eval compare <original readings> <other readings> [--shift S]".into());
        };
        let shift = args.number("shift")?.unwrap_or(0.0);
        print!("{}", compare::compare(&load_readings(Path::new(a))?, &load_readings(Path::new(b))?, shift));
        return Ok(());
    }
    args.only(&["observations", "save", "threads", "fps", "eyes"])?;
    let dir = PathBuf::from(args.positional.first().ok_or("usage: smash-eval <footage dir> [--observations FILE]")?);
    if !dir.join("session.json").exists() {
        println!("smash-eval: skipped, no footage at {} (it is not in the repository)", dir.display());
        return Ok(());
    }
    let session = read_json(&dir.join("session.json"))?;
    let date: String = dir.file_name().and_then(|n| n.to_str()).unwrap_or("").chars().take(10).collect();
    let eyes_path = match args.get("eyes") {
        Some(p) => PathBuf::from(p),
        None => Path::new(env!("CARGO_MANIFEST_DIR")).join("eval").join(format!("{date}.eyes.json")),
    };
    let eyes = if eyes_path.exists() { read_json(&eyes_path)? } else { Value::Null };

    let observations: Vec<Observation> = match args.get("observations") {
        Some(path) => std::fs::read_to_string(path)
            .map_err(|e| format!("{path}: {e}"))?
            .lines()
            .map(|l| serde_json::from_str(l).map_err(|e| format!("{path}: {e}")))
            .collect::<Result<_, _>>()?,
        None => {
            let mut options = Options::default();
            options.span.threads = args.number("threads")?.unwrap_or(2);
            options.fps = args.number("fps")?.unwrap_or(5.0);
            let lines = read_recording(&dir.join("game-preview.mp4"), Data::load(&data::default_dir())?, &options)?;
            observe(&lines)
        }
    };
    if let Some(path) = args.get("save") {
        let mut f = std::fs::File::create(path).map_err(|e| format!("{path}: {e}"))?;
        for o in &observations {
            writeln!(f, "{}", serde_json::to_string(o).unwrap()).map_err(|e| e.to_string())?;
        }
    }
    let (text, _) = eval::report(&observations, &session, &eyes);
    print!("{text}");
    Ok(())
}

fn main() {
    if let Err(e) = run() {
        eprintln!("smash-eval: {e}");
        std::process::exit(1);
    }
}
