//! Decoding a recording with ffmpeg, through pipes. Nothing here knows about
//! the game; the readers in the rest of the crate take plain frames and
//! samples, so another decoder can feed them just as well.

use crate::image::{FRAME_H, FRAME_W};
use crate::sound::{Fingerprinter, Row, SAMPLE_RATE};
use std::io::Read;
use std::path::Path;
use std::process::{Child, ChildStdout, Command, Stdio};

/// Which part of a recording to read, and how.
#[derive(Clone, Debug)]
pub struct Span {
    /// Seconds from the start of the recording.
    pub from: f64,
    /// Seconds from the start of the recording; `None` = to the end.
    pub to: Option<f64>,
    /// ffmpeg decoding threads.
    pub threads: usize,
    /// Added to every time reported. For a file that was cut out of a longer
    /// recording, the cut's start puts its times back on the recording's
    /// timeline.
    pub time_offset: f64,
}

fn base_command(path: &Path, span: &Span) -> Command {
    let mut cmd = Command::new("ffmpeg");
    cmd.args(["-v", "error", "-nostdin", "-threads", &span.threads.to_string()]);
    if span.from > 0.0 {
        cmd.args(["-ss", &format!("{:.3}", span.from)]);
    }
    if let Some(to) = span.to {
        cmd.args(["-t", &format!("{:.3}", (to - span.from).max(0.0))]);
    }
    cmd.arg("-i").arg(path);
    cmd.stdout(Stdio::piped()).stderr(Stdio::inherit());
    cmd
}

/// Where the game's picture is inside the recording's frame: x, y, width,
/// height in the recording's own pixels. `None` = the recording is framed
/// like the footage the layout was measured on (see `layout.rs`).
pub type Picture = Option<(u32, u32, u32, u32)>;

/// Frames of a recording at a steady rate, scaled to 1280x720 RGB.
pub struct VideoFrames {
    child: Child,
    out: ChildStdout,
    buf: Vec<u8>,
    index: u64,
    from: f64,
    fps: f64,
}

impl VideoFrames {
    pub fn open(path: &Path, span: &Span, fps: f64, picture: Picture) -> Result<Self, String> {
        let mut filter = format!("fps={fps}");
        match picture {
            // Put the game's picture where the layout expects it: inside the
            // same border as the reference capture.
            Some((x, y, w, h)) => filter.push_str(&format!(
                ",crop={w}:{h}:{x}:{y},scale=1228:689:flags=bilinear,pad={FRAME_W}:{FRAME_H}:24:14:black"
            )),
            None => filter.push_str(&format!(",scale={FRAME_W}:{FRAME_H}:flags=bilinear")),
        }
        let mut cmd = base_command(path, span);
        cmd.args(["-an", "-sn", "-vf", &filter, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
        let mut child = cmd.spawn().map_err(|e| format!("could not start ffmpeg: {e}"))?;
        let out = child.stdout.take().unwrap();
        Ok(VideoFrames { child, out, buf: vec![0u8; FRAME_W * FRAME_H * 3], index: 0, from: span.from + span.time_offset, fps })
    }

    /// The next frame and its time on the recording's timeline, or `None` at
    /// the end.
    pub fn next(&mut self) -> Option<(f64, &[u8])> {
        if self.out.read_exact(&mut self.buf).is_err() {
            return None;
        }
        let at = self.from + self.index as f64 / self.fps;
        self.index += 1;
        Some((at, &self.buf))
    }
}

impl Drop for VideoFrames {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The recording's first audio track as raw samples through a pipe: mono,
/// 16 kHz, signed 16-bit little-endian.
pub struct AudioSamples {
    child: Child,
    out: ChildStdout,
}

impl AudioSamples {
    pub fn open(path: &Path, span: &Span) -> Result<Self, String> {
        let mut cmd = base_command(path, span);
        cmd.args(["-vn", "-sn", "-map", "0:a:0", "-ac", "1", "-ar", &SAMPLE_RATE.to_string(), "-f", "s16le", "-"]);
        let mut child = cmd.spawn().map_err(|e| format!("could not start ffmpeg: {e}"))?;
        let out = child.stdout.take().unwrap();
        Ok(AudioSamples { child, out })
    }

    /// Up to `bytes` more bytes (a whole number of samples); empty at the end.
    pub fn read(&mut self, bytes: usize) -> Vec<u8> {
        let mut buf = vec![0u8; bytes & !1];
        let mut filled = 0;
        while filled < buf.len() {
            match self.out.read(&mut buf[filled..]) {
                Ok(0) | Err(_) => break,
                Ok(n) => filled += n,
            }
        }
        buf.truncate(filled & !1);
        buf
    }
}

impl Drop for AudioSamples {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The recording's first audio track as a fingerprint (see `sound.rs`).
/// The first row is at `span.from`.
pub fn audio_fingerprint(path: &Path, span: &Span) -> Result<Vec<Row>, String> {
    let mut cmd = base_command(path, span);
    cmd.args(["-vn", "-sn", "-map", "0:a:0", "-ac", "1", "-ar", &SAMPLE_RATE.to_string(), "-f", "s16le", "-"]);
    let mut child = cmd.spawn().map_err(|e| format!("could not start ffmpeg: {e}"))?;
    let mut out = child.stdout.take().unwrap();
    let mut fp = Fingerprinter::new();
    let mut bytes = vec![0u8; SAMPLE_RATE * 2 * 10]; // ten seconds at a time
    let mut carry: Option<u8> = None;
    let mut samples: Vec<f32> = Vec::with_capacity(SAMPLE_RATE * 10 + 1);
    loop {
        let n = out.read(&mut bytes).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        samples.clear();
        let mut i = 0;
        if let Some(lo) = carry.take() {
            samples.push(i16::from_le_bytes([lo, bytes[0]]) as f32 / 32768.0);
            i = 1;
        }
        while i + 1 < n {
            samples.push(i16::from_le_bytes([bytes[i], bytes[i + 1]]) as f32 / 32768.0);
            i += 2;
        }
        if i < n {
            carry = Some(bytes[i]);
        }
        fp.push(&samples);
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    if !status.success() && fp.rows.is_empty() {
        return Err("ffmpeg could not read the audio track".into());
    }
    Ok(fp.rows)
}
