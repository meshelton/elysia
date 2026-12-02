//! Puts smash-detect's reference data (`../smash-detect/data`: the portraits,
//! name plates, digits, splashes and sound fingerprints) inside the compiled
//! module, so a wheel carries everything it needs. `src/refdata.rs` writes it
//! out to a folder on first use, because the detector loads its data from a
//! folder.
//!
//! Writes `$OUT_DIR/refdata.rs` with `FILES` (path inside the data folder,
//! bytes) and `DIGEST`, a hash of all of it that names the folder.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

fn collect(dir: &Path, base: &Path, out: &mut Vec<PathBuf>) {
    let mut entries: Vec<PathBuf> = std::fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("{}: {e}", dir.display()))
        .map(|e| e.unwrap().path())
        .collect();
    entries.sort();
    for path in entries {
        if path.is_dir() {
            collect(&path, base, out);
        } else if matches!(path.extension().and_then(|e| e.to_str()), Some("png" | "json")) {
            out.push(path.strip_prefix(base).unwrap().to_path_buf());
        }
    }
}

fn main() {
    // Not canonicalized: on Windows that gives a `\\?\` path, and a plain
    // absolute path with `..` in it is fine for include_bytes!.
    let data = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("smash-detect").join("data");
    println!("cargo:rerun-if-changed={}", data.display());

    let mut files = Vec::new();
    collect(&data, &data, &mut files);

    // FNV-1a over every path and its bytes.
    let mut hash: u64 = 0xcbf29ce484222325;
    let mut feed = |bytes: &[u8]| {
        for b in bytes {
            hash ^= *b as u64;
            hash = hash.wrapping_mul(0x100000001b3);
        }
    };
    let mut code = String::from("pub static FILES: &[(&str, &[u8])] = &[\n");
    for rel in &files {
        // Forward slashes inside the data folder on every platform.
        let name = rel.components().map(|c| c.as_os_str().to_str().unwrap()).collect::<Vec<_>>().join("/");
        let full = data.join(rel);
        feed(name.as_bytes());
        feed(&std::fs::read(&full).unwrap());
        writeln!(code, "    ({name:?}, include_bytes!({:?})),", full.to_str().unwrap()).unwrap();
    }
    code.push_str("];\n");
    writeln!(code, "pub const DIGEST: &str = \"{hash:016x}\";").unwrap();

    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("refdata.rs");
    std::fs::write(out, code).unwrap();
}
