//! The detector interface: media from one feed in, observations out.
//!
//! A detector says what it wants (`Detector::wants`): video frames at a rate,
//! size and region of its choosing, mono sound at a sample rate of its
//! choosing, or both. Whoever feeds it (the offline pass with ffmpeg, later
//! the live pass with LiveKit) converts the feed to that and gives every
//! frame and every run of samples its time on the feed's own timeline.

use serde_json::{json, Value};
use std::fmt;

/// How a frame's bytes are laid out. Rows are packed with no padding.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PixelFormat {
    /// One byte per pixel: luma.
    Gray8,
    /// Three bytes per pixel: red, green, blue.
    Rgb24,
    /// Four bytes per pixel: red, green, blue, alpha (alpha is ignored).
    Rgba,
}

impl PixelFormat {
    pub fn bytes_per_pixel(self) -> usize {
        match self {
            PixelFormat::Gray8 => 1,
            PixelFormat::Rgb24 => 3,
            PixelFormat::Rgba => 4,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            PixelFormat::Gray8 => "gray8",
            PixelFormat::Rgb24 => "rgb24",
            PixelFormat::Rgba => "rgba",
        }
    }

    /// The names used across the Node boundary. `gray8` and `rgb24` are also
    /// ffmpeg's `gray` and `rgb24` pixel formats; `rgba` is what
    /// `@livekit/rtc-node` converts a live frame to.
    pub fn parse(name: &str) -> Option<PixelFormat> {
        match name {
            "gray8" => Some(PixelFormat::Gray8),
            "rgb24" => Some(PixelFormat::Rgb24),
            "rgba" => Some(PixelFormat::Rgba),
            _ => None,
        }
    }
}

/// One video frame from a feed, borrowed for the length of one `push`.
#[derive(Clone, Copy, Debug)]
pub struct Frame<'a> {
    pub width: u32,
    pub height: u32,
    pub format: PixelFormat,
    pub data: &'a [u8],
    /// Seconds on the feed's own timeline.
    pub at: f64,
}

impl<'a> Frame<'a> {
    /// Checks that the buffer is exactly `width * height * bytes_per_pixel`.
    pub fn new(
        width: u32,
        height: u32,
        format: PixelFormat,
        data: &'a [u8],
        at: f64,
    ) -> Result<Frame<'a>, DetectorError> {
        let expected = width as usize * height as usize * format.bytes_per_pixel();
        if width == 0 || height == 0 {
            return Err(DetectorError::new("a frame needs a width and a height"));
        }
        if data.len() != expected {
            return Err(DetectorError::new(format!(
                "frame data is {} bytes, but {}x{} {:?} needs {}",
                data.len(),
                width,
                height,
                format,
                expected
            )));
        }
        if !at.is_finite() {
            return Err(DetectorError::new("a frame's time must be a finite number"));
        }
        Ok(Frame { width, height, format, data, at })
    }
}

/// A run of mono sound from a feed, borrowed for the length of one
/// `push_audio`. Runs arrive in order and follow one another without gaps
/// unless `at` says otherwise.
#[derive(Clone, Copy, Debug)]
pub struct Audio<'a> {
    /// Samples per second.
    pub sample_rate: u32,
    /// Signed 16-bit samples, one channel. This is what ffmpeg's `s16le` and
    /// `@livekit/rtc-node`'s `AudioFrame.data` (an Int16Array) both hold.
    pub samples: &'a [i16],
    /// The time of the first sample, in seconds on the feed's own timeline.
    pub at: f64,
}

impl<'a> Audio<'a> {
    pub fn new(sample_rate: u32, samples: &'a [i16], at: f64) -> Result<Audio<'a>, DetectorError> {
        if sample_rate == 0 {
            return Err(DetectorError::new("sound needs a sample rate"));
        }
        if !at.is_finite() {
            return Err(DetectorError::new("a sound chunk's time must be a finite number"));
        }
        Ok(Audio { sample_rate, samples, at })
    }

    /// Seconds of sound in this run.
    pub fn duration(&self) -> f64 {
        self.samples.len() as f64 / f64::from(self.sample_rate)
    }
}

/// A part of the picture, as fractions of its width and height (0 to 1), so
/// one detector works on a 720p and a 1080p feed alike.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Region {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// The video a detector wants.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct VideoWants {
    /// Frames per second of feed time.
    pub fps: f64,
    /// The size frames are scaled to before the detector sees them.
    pub width: u32,
    pub height: u32,
    pub format: PixelFormat,
    /// Cut this part out of the picture first. `None` is the whole picture.
    pub region: Option<Region>,
}

/// The sound a detector wants: one channel at this sample rate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AudioWants {
    pub sample_rate: u32,
}

/// What a detector wants from its feed. At least one of the two.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Wants {
    pub video: Option<VideoWants>,
    pub audio: Option<AudioWants>,
}

impl Wants {
    /// The form this takes across the Node boundary:
    /// `{"video": {"fps","width","height","format","region"} | null, "audio": {"sampleRate"} | null}`.
    pub fn to_json(&self) -> Value {
        json!({
            "video": self.video.map(|v| json!({
                "fps": v.fps,
                "width": v.width,
                "height": v.height,
                "format": v.format.name(),
                "region": v.region.map(|r| json!({ "x": r.x, "y": r.y, "width": r.width, "height": r.height })),
            })),
            "audio": self.audio.map(|a| json!({ "sampleRate": a.sample_rate })),
        })
    }
}

/// What a detector saw. This is the seam with the game module: `kind` and
/// `data` are the module's vocabulary and mean nothing to this library. The
/// caller adds the session, feed and run ids.
#[derive(Clone, Debug, PartialEq)]
pub struct Observation {
    pub kind: String,
    /// Seconds on the feed's own timeline.
    pub at: f64,
    /// Always a JSON object.
    pub data: Value,
}

impl Observation {
    pub fn new(kind: &str, at: f64, data: Value) -> Observation {
        debug_assert!(data.is_object(), "an observation's data is a JSON object");
        Observation { kind: kind.to_string(), at, data }
    }

    pub fn to_json(&self) -> Value {
        json!({ "kind": self.kind, "at": self.at, "data": self.data })
    }
}

/// `[{"kind","at","data"}, ...]`, the form observations take across the Node
/// boundary.
pub fn observations_to_json(observations: &[Observation]) -> String {
    Value::Array(observations.iter().map(Observation::to_json).collect()).to_string()
}

#[derive(Clone, Debug, PartialEq)]
pub struct DetectorError(pub String);

impl DetectorError {
    pub fn new(message: impl Into<String>) -> DetectorError {
        DetectorError(message.into())
    }
}

impl fmt::Display for DetectorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for DetectorError {}

/// One detector instance listens to one feed and keeps its own state between
/// calls. Frames arrive in order, and so do runs of sound; when a detector
/// takes both, the two are interleaved by time as closely as the source
/// allows (the offline pass hands over whichever starts earlier).
///
/// `Send` because an instance lives on its feed's thread, not the thread that
/// created the handle. It does not need to be `Sync`: only that one thread
/// ever touches it.
pub trait Detector: Send {
    /// What to feed this detector. Asked once, after it is created; the
    /// answer may depend on the options it was created with.
    fn wants(&self) -> Wants;

    /// Looks at the next frame and returns what it saw, possibly nothing.
    /// Only called for detectors that want video.
    fn push_video(&mut self, _frame: &Frame<'_>) -> Result<Vec<Observation>, DetectorError> {
        Err(DetectorError::new("this detector does not take video"))
    }

    /// Listens to the next run of sound and returns what it heard, possibly
    /// nothing. Only called for detectors that want sound.
    fn push_audio(&mut self, _audio: &Audio<'_>) -> Result<Vec<Observation>, DetectorError> {
        Err(DetectorError::new("this detector does not take sound"))
    }

    /// Called once when the feed ends, for anything still pending.
    fn finish(&mut self) -> Result<Vec<Observation>, DetectorError> {
        Ok(Vec::new())
    }
}
