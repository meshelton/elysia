//! Python bindings for smash-detect. The Python package `smash_detect`
//! (python/smash_detect) wraps this extension, `smash_detect._native`.
//!
//! The work is in plain Rust (`reading`, `refdata`, `characters`); this file
//! only turns Python arguments into Rust ones and back, and lets go of the
//! GIL while a recording is read. Results cross over as JSON, through
//! Python's own `json.loads`.

pub mod characters;
pub mod reading;
pub mod refdata;

use pyo3::create_exception;
use pyo3::exceptions::PyException;
use pyo3::prelude::*;
use reading::{Options, Wanted};
use smash_detect::decode::Picture;
use smash_detect::hud::LineColour;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

create_exception!(smash_detect, SmashDetectError, PyException, "Reading a recording failed.");
create_exception!(
    smash_detect,
    FfmpegNotFoundError,
    SmashDetectError,
    "ffmpeg is not on the PATH; smash_detect needs it to decode recordings."
);

fn error(message: String) -> PyErr {
    if message.starts_with("ffmpeg was not found") {
        FfmpegNotFoundError::new_err(message)
    } else {
        SmashDetectError::new_err(message)
    }
}

fn from_json(py: Python<'_>, value: &serde_json::Value) -> PyResult<Py<PyAny>> {
    let text = serde_json::to_string(value).map_err(|e| SmashDetectError::new_err(e.to_string()))?;
    Ok(py.import("json")?.call_method1("loads", (text,))?.unbind())
}

fn options(
    known_names: Option<Vec<String>>,
    extra_data: Option<PathBuf>,
    picture: Option<(u32, u32, u32, u32)>,
    threads: usize,
    use_sound: bool,
) -> Options {
    Options { extra_data, known_names, picture: picture as Picture, threads: threads.max(1), use_sound }
}

/// Runs `work` without the GIL. `on_progress(seconds_read, seconds_total)`
/// is called now and then (with the GIL); Ctrl+C, or an exception raised by
/// `on_progress`, stops the work and is raised here.
fn without_gil<T: Send>(
    py: Python<'_>,
    on_progress: Option<Py<PyAny>>,
    work: impl FnOnce(reading::Progress) -> Result<T, String> + Send,
) -> PyResult<T> {
    let raised: Mutex<Option<PyErr>> = Mutex::new(None);
    let result = py.detach(|| {
        let mut report = |done: f64, total: Option<f64>| -> bool {
            Python::attach(|py| {
                let outcome = py
                    .check_signals()
                    .and_then(|_| on_progress.as_ref().map_or(Ok(()), |f| f.call1(py, (done, total)).map(|_| ())));
                match outcome {
                    Ok(()) => true,
                    Err(e) => {
                        *raised.lock().unwrap() = Some(e);
                        false
                    }
                }
            })
        };
        work(&mut report)
    });
    if let Some(e) = raised.into_inner().unwrap() {
        return Err(e);
    }
    result.map_err(error)
}

/// For each game, who played which character, the mode and who won.
///
/// `games` is a list of `(start, end)` in seconds (either may be None), as
/// found by something else, e.g. a sound detector. Returns one dict per game,
/// in the same order; see the package's README for the fields. Needs ffmpeg
/// on the PATH.
#[pyfunction]
#[pyo3(signature = (recording, games, *, known_names=None, extra_data=None, picture=None, threads=2, use_sound=true, on_progress=None))]
#[allow(clippy::too_many_arguments)]
fn read_games(
    py: Python<'_>,
    recording: PathBuf,
    games: Vec<(Option<f64>, Option<f64>)>,
    known_names: Option<Vec<String>>,
    extra_data: Option<PathBuf>,
    picture: Option<(u32, u32, u32, u32)>,
    threads: usize,
    use_sound: bool,
    on_progress: Option<Py<PyAny>>,
) -> PyResult<Py<PyAny>> {
    let wanted: Vec<Wanted> = games.into_iter().map(|(start, end)| Wanted { start, end }).collect();
    let opt = options(known_names, extra_data, picture, threads, use_sound);
    let found = without_gil(py, on_progress, |progress| reading::read_games(&recording, &wanted, &opt, progress))?;
    from_json(py, &serde_json::Value::Array(found))
}

/// smash-detect's raw observations for `from_s..to_s` seconds of a recording
/// (`to_s=None`: to the end), as dicts `{"kind", "at", "data"}` in time
/// order. Their names and fields are smash-detect's own and may change
/// between versions (crates/smash-detect/OBSERVATIONS.md); `read_games` is
/// the stable interface.
#[pyfunction]
#[pyo3(signature = (recording, from_s=0.0, to_s=None, *, known_names=None, extra_data=None, picture=None, threads=2, use_sound=true, on_progress=None))]
#[allow(clippy::too_many_arguments)]
fn detect(
    py: Python<'_>,
    recording: PathBuf,
    from_s: f64,
    to_s: Option<f64>,
    known_names: Option<Vec<String>>,
    extra_data: Option<PathBuf>,
    picture: Option<(u32, u32, u32, u32)>,
    threads: usize,
    use_sound: bool,
    on_progress: Option<Py<PyAny>>,
) -> PyResult<Py<PyAny>> {
    let opt = options(known_names, extra_data, picture, threads, use_sound);
    let found = without_gil(py, on_progress, |progress| reading::observations(&recording, from_s, to_s, &opt, progress))?;
    let value = serde_json::to_value(&found).map_err(|e| SmashDetectError::new_err(e.to_string()))?;
    from_json(py, &value)
}

/// Cut a new reference picture out of a recording: the median of `region` over
/// the moments `at` (seconds), with pixels that changed between them made
/// transparent. `region` is smash-detect's region name, e.g. `name:2:0` (the
/// name plate of the left player of two) or `portrait:3:2` (the portrait of
/// the right player of three). `drop` (red, blue, yellow, green) also clears
/// that colour's diamond behind a portrait. Returns (pixels kept, pixels).
#[pyfunction]
#[pyo3(signature = (recording, region, at, out, *, drop=None, picture=None, steady=18.0))]
#[allow(clippy::too_many_arguments)]
fn cut(
    py: Python<'_>,
    recording: PathBuf,
    region: &str,
    at: Vec<f64>,
    out: PathBuf,
    drop: Option<&str>,
    picture: Option<(u32, u32, u32, u32)>,
    steady: f32,
) -> PyResult<(usize, usize)> {
    let rect = smash_detect::layout::named_rect(region).map_err(error)?;
    let drop = match drop {
        None => None,
        Some("red") => Some(LineColour::Red),
        Some("blue") => Some(LineColour::Blue),
        Some("yellow") => Some(LineColour::Yellow),
        Some("green") => Some(LineColour::Green),
        Some(other) => return Err(SmashDetectError::new_err(format!("drop: '{other}' is not red, blue, yellow or green"))),
    };
    if at.is_empty() {
        return Err(SmashDetectError::new_err("at: give at least one time"));
    }
    if let Some(dir) = out.parent().filter(|d| !d.as_os_str().is_empty()) {
        std::fs::create_dir_all(dir).map_err(|e| error(format!("{}: {e}", dir.display())))?;
    }
    py.detach(|| {
        reading::check_ffmpeg()?;
        smash_detect::tools::cut(&recording, picture, rect, &at, steady, drop, &out)
    })
    .map_err(error)
}

/// The nicknames and character ids the detector knows, built in plus those in
/// `extra_data`: `{"names": [...], "characters": [...]}`.
#[pyfunction]
#[pyo3(signature = (extra_data=None))]
fn known_labels(py: Python<'_>, extra_data: Option<PathBuf>) -> PyResult<Py<PyAny>> {
    let data = refdata::load(extra_data.as_deref().map(Path::new)).map_err(error)?;
    let (names, characters) = refdata::labels(&data);
    from_json(py, &serde_json::json!({ "names": names, "characters": characters }))
}

/// The fighter's name ("Mr. Game & Watch") for a character id
/// ("mr-game-and-watch"), or None.
#[pyfunction]
fn character_name(id: &str) -> Option<&'static str> {
    characters::name_of(id)
}

#[pymodule(name = "_native")]
fn native(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(read_games, m)?)?;
    m.add_function(wrap_pyfunction!(detect, m)?)?;
    m.add_function(wrap_pyfunction!(cut, m)?)?;
    m.add_function(wrap_pyfunction!(known_labels, m)?)?;
    m.add_function(wrap_pyfunction!(character_name, m)?)?;
    m.add("SmashDetectError", m.py().get_type::<SmashDetectError>())?;
    m.add("FfmpegNotFoundError", m.py().get_type::<FfmpegNotFoundError>())?;
    m.add("__version__", env!("CARGO_PKG_VERSION"))?;
    Ok(())
}
