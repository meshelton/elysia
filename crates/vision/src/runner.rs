//! One thread per feed.
//!
//! A `FeedRunner` owns one detector instance on its own thread. Frames and
//! runs of sound are handed to it through a bounded queue and each answer
//! comes back through a callback, so the thread that pushes (in Node: the
//! event loop) never runs detector code and never waits.
//!
//! - Frames and sound are processed in the order they were pushed.
//! - The queue is bounded: when it is full a push is refused with `Busy`
//!   instead of piling media up in memory.
//! - A panic in the detector is caught. That push and every later one fail
//!   with `Panicked`; the process carries on. (An abort or a segfault cannot
//!   be caught: that is what the supervised child process is for.)
//!
//! Nothing here depends on Node, so `cargo test` covers it.

use crate::detector::{Audio, Detector, DetectorError, Frame, Observation, PixelFormat, Wants};
use crate::registry::Registry;
use serde_json::Value;
use std::any::Any;
use std::fmt;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::mpsc::{sync_channel, SyncSender, TrySendError};
use std::thread;

/// Frame bytes that can be sent to the feed's thread: a `Vec<u8>` the runner
/// owns, or memory borrowed from somewhere that promises to keep it alive and
/// unchanged until the answer callback has run.
pub trait Pixels: Send {
    fn bytes(&self) -> &[u8];
}

impl Pixels for Vec<u8> {
    fn bytes(&self) -> &[u8] {
        self
    }
}

pub struct FrameJob {
    pub width: u32,
    pub height: u32,
    pub format: PixelFormat,
    pub at: f64,
    pub pixels: Box<dyn Pixels>,
}

/// A run of mono sound. The runner owns the samples: sound is small (16 kHz
/// mono is 32 kB a second), so it is always copied.
pub struct AudioJob {
    pub sample_rate: u32,
    pub at: f64,
    pub samples: Vec<i16>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum RunnerError {
    /// The detector refused the frame, the sound or its options.
    Detector(String),
    /// The detector panicked, now or on an earlier frame.
    Panicked(String),
    /// Too many frames or runs of sound are already waiting.
    Busy { max_queued: usize },
    /// The feed was closed, or its thread is gone.
    Closed,
}

impl fmt::Display for RunnerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RunnerError::Detector(message) => f.write_str(message),
            RunnerError::Panicked(message) => write!(f, "the detector panicked: {}", message),
            RunnerError::Busy { max_queued } => write!(
                f,
                "the detector is busy: {} pushes are already waiting (await each push, or drop frames)",
                max_queued
            ),
            RunnerError::Closed => f.write_str("the detector is closed"),
        }
    }
}

impl RunnerError {
    /// A short, stable name for callers to switch on.
    pub fn code(&self) -> &'static str {
        match self {
            RunnerError::Detector(_) => "DETECTOR",
            RunnerError::Panicked(_) => "PANICKED",
            RunnerError::Busy { .. } => "BUSY",
            RunnerError::Closed => "CLOSED",
        }
    }
}

pub type Answer = Result<Vec<Observation>, RunnerError>;
/// Called exactly once per job, on the feed's thread (or on the pushing
/// thread when the job is refused).
pub type Done = Box<dyn FnOnce(Answer) + Send>;

enum Job {
    Video(FrameJob, Done),
    Audio(AudioJob, Done),
    Finish(Done),
}

/// The handle to a feed's thread. Dropping it ends the thread once the frames
/// already queued are done.
pub struct FeedRunner {
    sender: SyncSender<Job>,
    max_queued: usize,
    wants: Wants,
}

pub const DEFAULT_MAX_QUEUED: usize = 4;

impl FeedRunner {
    /// Starts the feed's thread and creates the detector on it (creating a
    /// real detector may load templates or models, so that is off the
    /// caller's thread too). `ready` is called once, on the new thread.
    pub fn spawn(
        module_id: String,
        options: Value,
        max_queued: usize,
        ready: Box<dyn FnOnce(Result<FeedRunner, RunnerError>) + Send>,
    ) {
        let max_queued = max_queued.max(1);
        let (sender, receiver) = sync_channel::<Job>(max_queued);
        let name = format!("vision-{}", module_id);
        let spawned = thread::Builder::new().name(name).spawn(move || {
            let created = catch_unwind(AssertUnwindSafe(|| Registry::builtin().create(&module_id, &options)));
            let mut detector: Box<dyn Detector> = match created {
                Ok(Ok(detector)) => detector,
                Ok(Err(DetectorError(message))) => return ready(Err(RunnerError::Detector(message))),
                Err(panic) => return ready(Err(RunnerError::Panicked(panic_message(panic)))),
            };
            let wants = detector.wants();
            ready(Ok(FeedRunner { sender, max_queued, wants }));

            // After a panic the detector's state cannot be trusted, so it is
            // never called again.
            let mut poisoned: Option<String> = None;
            while let Ok(job) = receiver.recv() {
                let (done, work): (Done, Box<dyn FnOnce(&mut dyn Detector) -> Result<Vec<Observation>, DetectorError>>) =
                    match job {
                        Job::Video(frame, done) => (
                            done,
                            Box::new(move |detector| {
                                let view =
                                    Frame::new(frame.width, frame.height, frame.format, frame.pixels.bytes(), frame.at)?;
                                detector.push_video(&view)
                            }),
                        ),
                        Job::Audio(audio, done) => (
                            done,
                            Box::new(move |detector| {
                                detector.push_audio(&Audio::new(audio.sample_rate, &audio.samples, audio.at)?)
                            }),
                        ),
                        Job::Finish(done) => (done, Box::new(|detector| detector.finish())),
                    };
                if let Some(message) = &poisoned {
                    done(Err(RunnerError::Panicked(format!("{} (on an earlier push)", message))));
                    continue;
                }
                match catch_unwind(AssertUnwindSafe(|| work(detector.as_mut()))) {
                    Ok(Ok(observations)) => done(Ok(observations)),
                    Ok(Err(DetectorError(message))) => done(Err(RunnerError::Detector(message))),
                    Err(panic) => {
                        let message = panic_message(panic);
                        poisoned = Some(message.clone());
                        done(Err(RunnerError::Panicked(message)));
                    }
                }
            }
        });
        // If the thread could not be started, `ready` was dropped with the
        // closure; the Node binding turns a dropped promise into a rejection.
        drop(spawned);
    }

    /// What the detector asked to be fed.
    pub fn wants(&self) -> Wants {
        self.wants
    }

    /// Queues a frame. `done` is always called: with the observations, or
    /// with the reason the frame was not processed.
    pub fn push_video(&self, frame: FrameJob, done: Done) {
        self.submit(Job::Video(frame, done));
    }

    /// Queues a run of sound, on the same terms as a frame.
    pub fn push_audio(&self, audio: AudioJob, done: Done) {
        self.submit(Job::Audio(audio, done));
    }

    /// Queues the end of the feed: `done` gets whatever the detector still
    /// had pending. Media pushed earlier is finished first.
    pub fn finish(&self, done: Done) {
        self.submit(Job::Finish(done));
    }

    fn submit(&self, job: Job) {
        match self.sender.try_send(job) {
            Ok(()) => {}
            Err(TrySendError::Full(job)) => job.done()(Err(RunnerError::Busy { max_queued: self.max_queued })),
            Err(TrySendError::Disconnected(job)) => job.done()(Err(RunnerError::Closed)),
        }
    }
}

impl Job {
    fn done(self) -> Done {
        match self {
            Job::Video(_, done) | Job::Audio(_, done) | Job::Finish(done) => done,
        }
    }
}

fn panic_message(panic: Box<dyn Any + Send>) -> String {
    if let Some(text) = panic.downcast_ref::<&str>() {
        (*text).to_string()
    } else if let Some(text) = panic.downcast_ref::<String>() {
        text.clone()
    } else {
        "unknown panic".to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_pattern::{render, tone};
    use serde_json::json;
    use std::sync::mpsc::{channel, Receiver};
    use std::time::Duration;

    const WAIT: Duration = Duration::from_secs(10);

    fn start(options: Value, max_queued: usize) -> Result<FeedRunner, RunnerError> {
        let (tx, rx) = channel();
        FeedRunner::spawn("test-pattern".to_string(), options, max_queued, Box::new(move |r| tx.send(r).unwrap()));
        rx.recv_timeout(WAIT).unwrap()
    }

    fn frame(at: f64, marker: Option<u8>) -> FrameJob {
        FrameJob {
            width: 320,
            height: 180,
            format: PixelFormat::Gray8,
            at,
            pixels: Box::new(render(320, 180, PixelFormat::Gray8, marker, 60)),
        }
    }

    fn push(runner: &FeedRunner, job: FrameJob) -> Receiver<(Answer, thread::ThreadId)> {
        let (tx, rx) = channel();
        runner.push_video(job, Box::new(move |answer| tx.send((answer, thread::current().id())).unwrap()));
        rx
    }

    #[test]
    fn takes_sound_and_frames_in_the_order_pushed_and_reports_what_it_wants() {
        let runner = start(json!({}), 16).unwrap();
        assert_eq!(runner.wants().audio.unwrap().sample_rate, 16_000);
        assert_eq!(runner.wants().video.unwrap().fps, 4.0);

        let (tx, rx) = channel();
        let answer = |tx: &std::sync::mpsc::Sender<Answer>| -> Done {
            let tx = tx.clone();
            Box::new(move |answer| tx.send(answer).unwrap())
        };
        // Half a second of sound with a tone from 0.2 s, a frame, then silence.
        let sound = tone(16_000, 0.5, 1000.0, &[(0.2, 0.5)]);
        runner.push_audio(AudioJob { sample_rate: 16_000, at: 0.0, samples: sound }, answer(&tx));
        runner.push_video(frame(0.25, Some(9)), answer(&tx));
        runner.push_audio(AudioJob { sample_rate: 16_000, at: 0.5, samples: vec![0; 8000] }, answer(&tx));
        let kinds: Vec<Vec<(String, f64)>> = (0..3)
            .map(|_| rx.recv_timeout(WAIT).unwrap().unwrap().into_iter().map(|o| (o.kind, o.at)).collect())
            .collect();
        assert_eq!(
            kinds,
            vec![vec![("tone".to_string(), 0.2)], vec![("marker".to_string(), 0.25)], vec![("tone-end".to_string(), 0.5)]]
        );
    }

    #[test]
    fn answers_in_order_from_another_thread() {
        let runner = start(json!({}), 64).unwrap();
        let answers: Vec<_> = (0..50u8).map(|i| push(&runner, frame(f64::from(i) * 0.25, Some(i)))).collect();
        for (i, rx) in answers.into_iter().enumerate() {
            let (answer, thread_id) = rx.recv_timeout(WAIT).unwrap();
            assert_ne!(thread_id, thread::current().id());
            assert_eq!(answer.unwrap(), vec![Observation::new("marker", i as f64 * 0.25, json!({ "value": i }))]);
        }
    }

    #[test]
    fn reports_bad_options_and_unknown_modules() {
        let error = start(json!({ "nope": 1 }), 4).err().unwrap();
        assert_eq!(error, RunnerError::Detector("test-pattern: unknown option \"nope\"".into()));

        let (tx, rx) = channel();
        FeedRunner::spawn("smash".into(), json!({}), 4, Box::new(move |r| tx.send(r.err()).unwrap()));
        let error = rx.recv_timeout(WAIT).unwrap().unwrap();
        assert_eq!(error.code(), "DETECTOR");
    }

    #[test]
    fn refuses_frames_when_the_queue_is_full_instead_of_keeping_them() {
        // Each frame takes 100 ms; one is in progress and one may wait.
        let runner = start(json!({ "simulateWorkMs": 100 }), 1).unwrap();
        let answers: Vec<_> = (0..6).map(|i| push(&runner, frame(f64::from(i), None))).collect();
        let results: Vec<Answer> = answers.into_iter().map(|rx| rx.recv_timeout(WAIT).unwrap().0).collect();
        let busy = results.iter().filter(|r| matches!(r, Err(RunnerError::Busy { max_queued: 1 }))).count();
        let ok = results.iter().filter(|r| r.is_ok()).count();
        assert!(results[0].is_ok());
        assert!(busy >= 3, "{:?}", results);
        assert_eq!(ok + busy, 6);
    }

    #[test]
    fn a_wrong_sized_frame_fails_that_push_only() {
        let runner = start(json!({}), 4).unwrap();
        let mut bad = frame(0.0, None);
        bad.pixels = Box::new(vec![0u8; 10]);
        let error = push(&runner, bad).recv_timeout(WAIT).unwrap().0.unwrap_err();
        assert_eq!(error, RunnerError::Detector("frame data is 10 bytes, but 320x180 Gray8 needs 57600".into()));
        assert_eq!(push(&runner, frame(1.0, Some(3))).recv_timeout(WAIT).unwrap().0.unwrap().len(), 1);
    }

    #[test]
    fn a_panic_fails_that_frame_and_the_ones_after_it_but_not_the_process() {
        std::env::set_var(crate::fault::ALLOW_ENV, "1");
        let runner = start(json!({ "fault": { "kind": "panic", "atFrame": 1 } }), 4).unwrap();
        assert!(push(&runner, frame(0.0, None)).recv_timeout(WAIT).unwrap().0.is_ok());
        let error = push(&runner, frame(1.0, None)).recv_timeout(WAIT).unwrap().0.unwrap_err();
        assert_eq!(error, RunnerError::Panicked("deliberate panic (fault injection)".into()));
        let error = push(&runner, frame(2.0, None)).recv_timeout(WAIT).unwrap().0.unwrap_err();
        assert_eq!(error, RunnerError::Panicked("deliberate panic (fault injection) (on an earlier push)".into()));

        // A new detector for the same feed works.
        let fresh = start(json!({}), 4).unwrap();
        assert!(push(&fresh, frame(0.0, None)).recv_timeout(WAIT).unwrap().0.is_ok());
    }

    #[test]
    fn finish_runs_after_the_queued_frames() {
        let runner = start(json!({ "simulateWorkMs": 20 }), 4).unwrap();
        let first = push(&runner, frame(0.0, Some(1)));
        let (tx, rx) = channel();
        runner.finish(Box::new(move |answer| tx.send(answer).unwrap()));
        assert_eq!(rx.recv_timeout(WAIT).unwrap().unwrap(), vec![]);
        // The frame's answer was sent before finish's.
        assert!(first.try_recv().unwrap().0.is_ok());
    }
}
