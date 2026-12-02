//! The Neon binding: what Node sees. `packages/vision/src/native.ts` is the
//! only caller and holds the matching TypeScript types.
//!
//! Every export returns a promise and does its work on a Rust thread
//! (DESIGN.md, "Architecture"). The JavaScript thread only parses arguments,
//! hands the media over, and later turns the answer into a JavaScript value.
//!
//! How this uses Neon 1.1.2 (read from the crate's source, not from memory):
//! - `cx.promise()` gives a `Deferred` (which is `Send`) and the `JsPromise`;
//!   `Deferred::try_settle_with(&channel, f)` runs `f` on the JavaScript
//!   thread, and a thrown error there rejects the promise
//!   (`types_impl/promise.rs`).
//! - A `Deferred` dropped without being settled rejects its promise with
//!   "`neon::types::Deferred` was dropped without being settled" (Node-API 6
//!   and later). So a feed thread that dies cannot leave a promise pending.
//! - A `Channel` made with `cx.channel()` keeps the event loop alive until it
//!   is dropped (`event/channel.rs`). One is made per call, so the process
//!   stays up while an answer is owed, and an idle detector does not hold it.
//! - `Root<T>` keeps a JavaScript value alive from another thread
//!   (`handle/root.rs`); it should be released on the JavaScript thread.
//!
//! Observations cross as one JSON string per call: their `data` is opaque to
//! this library, and one string is one allocation however many there are.

use crate::detector::{observations_to_json, PixelFormat};
use crate::fault::{self, Fault};
use crate::registry::Registry;
use crate::runner::{Answer, AudioJob, Done, FeedRunner, FrameJob, Pixels, RunnerError, DEFAULT_MAX_QUEUED};
use neon::prelude::*;
use neon::types::buffer::TypedArray;
use neon::types::JsUint8Array;
use std::cell::RefCell;

/// The JavaScript handle to one feed's detector. Garbage collection of a
/// handle that was never closed drops the runner, which ends its thread.
struct Feed {
    runner: RefCell<Option<FeedRunner>>,
}

impl Finalize for Feed {}

/// Frame bytes that still belong to a JavaScript `Uint8Array`.
///
/// Safety contract, kept by `packages/vision`: the array is rooted until the
/// answer has been delivered (so its memory cannot be collected), and the
/// caller does not write to it, detach it or transfer it until the promise
/// settles. `pushBorrowed` in the TypeScript wrapper documents this.
struct BorrowedPixels {
    pointer: *const u8,
    length: usize,
}

unsafe impl Send for BorrowedPixels {}

impl Pixels for BorrowedPixels {
    fn bytes(&self) -> &[u8] {
        if self.length == 0 {
            return &[];
        }
        unsafe { std::slice::from_raw_parts(self.pointer, self.length) }
    }
}

fn reject<'a, C: Context<'a>, T: Value>(cx: &mut C, error: &RunnerError) -> JsResult<'a, T> {
    let js_error = cx.error(error.to_string())?;
    let code = cx.string(error.code());
    js_error.set(cx, "code", code)?;
    cx.throw(js_error)
}

/// `detectorCreate(moduleId, optionsJson, maxQueued) -> Promise<{ feed, wants }>`
///
/// `feed` is the handle the other exports take; `wants` is JSON saying what
/// media the detector asked for (`Wants::to_json`).
fn detector_create(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let module_id = cx.argument::<JsString>(0)?.value(&mut cx);
    let options_json = cx.argument::<JsString>(1)?.value(&mut cx);
    let max_queued = cx.argument::<JsNumber>(2)?.value(&mut cx);
    let options: serde_json::Value = match serde_json::from_str(&options_json) {
        Ok(options) => options,
        Err(error) => return cx.throw_error(format!("detector options are not JSON: {}", error)),
    };
    let max_queued = if max_queued >= 1.0 { max_queued as usize } else { DEFAULT_MAX_QUEUED };

    let channel = cx.channel();
    let (deferred, promise) = cx.promise();
    FeedRunner::spawn(
        module_id,
        options,
        max_queued,
        Box::new(move |started| {
            let _ = deferred.try_settle_with(&channel, move |mut cx| match started {
                Ok(runner) => {
                    let wants = cx.string(runner.wants().to_json().to_string());
                    let feed = cx.boxed(Feed { runner: RefCell::new(Some(runner)) });
                    let created = cx.empty_object();
                    created.set(&mut cx, "feed", feed)?;
                    created.set(&mut cx, "wants", wants)?;
                    Ok(created)
                }
                Err(error) => reject(&mut cx, &error),
            });
        }),
    );
    Ok(promise)
}

/// `detectorPushVideo(feed, data, width, height, format, at, borrow) -> Promise<string>`
///
/// With `borrow` false the bytes are copied once here, on the JavaScript
/// thread, and the caller may reuse its buffer straight away. With `borrow`
/// true nothing is copied and the buffer is the caller's to leave alone until
/// the promise settles.
fn detector_push_video(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let feed = cx.argument::<JsBox<Feed>>(0)?;
    let data = cx.argument::<JsUint8Array>(1)?;
    let width = cx.argument::<JsNumber>(2)?.value(&mut cx);
    let height = cx.argument::<JsNumber>(3)?.value(&mut cx);
    let format_name = cx.argument::<JsString>(4)?.value(&mut cx);
    let at = cx.argument::<JsNumber>(5)?.value(&mut cx);
    let borrow = cx.argument::<JsBoolean>(6)?.value(&mut cx);

    let Some(format) = PixelFormat::parse(&format_name) else {
        return cx.throw_error(format!("unknown pixel format \"{}\" (gray8, rgb24 or rgba)", format_name));
    };
    if !(width >= 1.0 && width <= 16384.0 && height >= 1.0 && height <= 16384.0) {
        return cx.throw_error("a frame's width and height must be from 1 to 16384");
    }

    let (pixels, root): (Box<dyn Pixels>, Option<Root<JsUint8Array>>) = if borrow {
        let slice = data.as_slice(&cx);
        let borrowed = BorrowedPixels { pointer: slice.as_ptr(), length: slice.len() };
        (Box::new(borrowed), Some(data.root(&mut cx)))
    } else {
        (Box::new(data.as_slice(&cx).to_vec()), None)
    };
    let job = FrameJob { width: width as u32, height: height as u32, format, at, pixels };

    let channel = cx.channel();
    let (deferred, promise) = cx.promise();
    let done: Done = Box::new(move |answer: Answer| {
        let _ = deferred.try_settle_with(&channel, move |mut cx| {
            if let Some(root) = root {
                root.drop(&mut cx);
            }
            match answer {
                Ok(observations) => Ok(cx.string(observations_to_json(&observations))),
                Err(error) => reject(&mut cx, &error),
            }
        });
    });

    match feed.runner.borrow().as_ref() {
        Some(runner) => runner.push_video(job, done),
        None => done(Err(RunnerError::Closed)),
    }
    Ok(promise)
}

/// `detectorPushAudio(feed, data, sampleRate, at) -> Promise<string>`
///
/// `data` is the bytes of signed 16-bit samples in the machine's byte order,
/// one channel: an Int16Array's memory, or ffmpeg's `s16le` on the
/// little-endian machines this runs on. The samples are copied once here.
/// Sound is small (16 kHz mono is 32 kB a second), so there is no borrowed
/// form; the copy also takes care of a byte offset that is not a multiple of
/// two, which a Buffer may have.
fn detector_push_audio(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let feed = cx.argument::<JsBox<Feed>>(0)?;
    let data = cx.argument::<JsUint8Array>(1)?;
    let sample_rate = cx.argument::<JsNumber>(2)?.value(&mut cx);
    let at = cx.argument::<JsNumber>(3)?.value(&mut cx);
    if !(sample_rate >= 1.0 && sample_rate <= 768_000.0) {
        return cx.throw_error("a sample rate must be from 1 to 768000");
    }
    let bytes = data.as_slice(&cx);
    if bytes.len() % 2 != 0 {
        return cx.throw_error(format!("sound data is {} bytes, which is not a whole number of 16-bit samples", bytes.len()));
    }
    let samples: Vec<i16> = bytes.chunks_exact(2).map(|pair| i16::from_ne_bytes([pair[0], pair[1]])).collect();
    let job = AudioJob { sample_rate: sample_rate as u32, at, samples };

    let channel = cx.channel();
    let (deferred, promise) = cx.promise();
    let done: Done = Box::new(move |answer: Answer| {
        let _ = deferred.try_settle_with(&channel, move |mut cx| match answer {
            Ok(observations) => Ok(cx.string(observations_to_json(&observations))),
            Err(error) => reject(&mut cx, &error),
        });
    });
    match feed.runner.borrow().as_ref() {
        Some(runner) => runner.push_audio(job, done),
        None => done(Err(RunnerError::Closed)),
    }
    Ok(promise)
}

/// `detectorClose(handle) -> Promise<string>`: the detector's last
/// observations, after everything already pushed. The feed's thread ends.
fn detector_close(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let feed = cx.argument::<JsBox<Feed>>(0)?;
    let channel = cx.channel();
    let (deferred, promise) = cx.promise();
    let done: Done = Box::new(move |answer: Answer| {
        let _ = deferred.try_settle_with(&channel, move |mut cx| match answer {
            Ok(observations) => Ok(cx.string(observations_to_json(&observations))),
            Err(error) => reject(&mut cx, &error),
        });
    });
    // Taking the runner out makes later pushes fail with CLOSED; dropping it
    // after `finish` lets the thread end once the queue is empty.
    match feed.runner.borrow_mut().take() {
        Some(runner) => runner.finish(done),
        None => done(Err(RunnerError::Closed)),
    }
    Ok(promise)
}

/// `detectorIds() -> Promise<string[]>`: the module ids in the registry.
fn detector_ids(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let channel = cx.channel();
    let (deferred, promise) = cx.promise();
    std::thread::spawn(move || {
        let ids = Registry::builtin().module_ids();
        let _ = deferred.try_settle_with(&channel, move |mut cx| {
            let array = cx.empty_array();
            for (index, id) in ids.iter().enumerate() {
                let value = cx.string(id);
                array.set(&mut cx, index as u32, value)?;
            }
            Ok(array)
        });
    });
    Ok(promise)
}

/// `fault(kind) -> Promise<never>`: fails on purpose on a new Rust thread.
/// `abort` and `segfault` kill the process; `panic` ends only that thread and
/// the promise rejects; `hang` spins a thread for ever and the promise stays
/// pending. Refused unless the process has `SC_VISION_ALLOW_FAULTS=1`.
fn fault_export(mut cx: FunctionContext) -> JsResult<JsPromise> {
    let name = cx.argument::<JsString>(0)?.value(&mut cx);
    let Some(kind) = Fault::parse(&name) else {
        return cx.throw_error(format!("unknown fault \"{}\" (abort, segfault, panic or hang)", name));
    };
    if !fault::allowed() {
        return cx.throw_error(format!("fault injection is off (start the process with {}=1)", fault::ALLOW_ENV));
    }
    let channel = cx.channel();
    let (deferred, promise) = cx.promise();
    std::thread::spawn(move || {
        // The promise's two halves live on this thread. A panic unwinds and
        // drops `deferred`, which rejects the promise.
        let _keep = (deferred, channel);
        fault::trigger(kind)
    });
    Ok(promise)
}

#[neon::main]
fn main(mut cx: ModuleContext) -> NeonResult<()> {
    cx.export_function("detectorCreate", detector_create)?;
    cx.export_function("detectorPushVideo", detector_push_video)?;
    cx.export_function("detectorPushAudio", detector_push_audio)?;
    cx.export_function("detectorClose", detector_close)?;
    cx.export_function("detectorIds", detector_ids)?;
    cx.export_function("fault", fault_export)?;
    Ok(())
}
