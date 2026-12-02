//! Deliberate native failures, for proving that a crash in this library
//! cannot take down the process that supervises it (phase 6 spike).
//!
//! They only work when the process was started with `SC_VISION_ALLOW_FAULTS=1`,
//! so nothing in production can trigger one by sending odd options.

use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fault {
    /// `abort()`: the process dies with SIGABRT.
    Abort,
    /// A write through a null pointer: the process dies with SIGSEGV.
    Segfault,
    /// A Rust panic. The feed thread catches it; the process lives.
    Panic,
    /// A loop that never ends. Nothing dies; the caller never gets an answer.
    Hang,
}

impl Fault {
    pub fn parse(name: &str) -> Option<Fault> {
        match name {
            "abort" => Some(Fault::Abort),
            "segfault" => Some(Fault::Segfault),
            "panic" => Some(Fault::Panic),
            "hang" => Some(Fault::Hang),
            _ => None,
        }
    }
}

pub const ALLOW_ENV: &str = "SC_VISION_ALLOW_FAULTS";

pub fn allowed() -> bool {
    std::env::var(ALLOW_ENV).map(|v| v == "1").unwrap_or(false)
}

/// Does the damage on the calling thread. Only `Panic` returns control (by
/// unwinding).
pub fn trigger(fault: Fault) -> ! {
    match fault {
        Fault::Abort => std::process::abort(),
        Fault::Segfault => {
            // black_box keeps the compiler from seeing a constant null and
            // replacing the write with a trap instruction (which would be
            // SIGILL, not the SIGSEGV a real bad pointer gives).
            let pointer = std::hint::black_box(std::ptr::null_mut::<u8>());
            unsafe { pointer.write_volatile(1) };
            // Not reached; abort is here so the function never returns even
            // on a platform where page zero is writable.
            std::process::abort()
        }
        Fault::Panic => panic!("deliberate panic (fault injection)"),
        Fault::Hang => loop {
            std::hint::spin_loop();
        },
    }
}

/// Uses the CPU for about this long, to stand in for a detector that does
/// real work (template matching and OCR cost milliseconds per frame; the test
/// pattern costs microseconds).
pub fn burn(duration: Duration) {
    let end = Instant::now() + duration;
    let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
    while Instant::now() < end {
        for _ in 0..1000 {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
        }
        std::hint::black_box(x);
    }
}
