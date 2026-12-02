//! The one interface to the operating system.
//!
//! Everything that differs between Windows, Linux and macOS asks a [`System`]
//! which one it is on, and reaches the outside world through it: environment
//! variables, "is this program installed", running a helper command, starting
//! OBS. The logic above it is plain code that takes the answers, so the
//! Windows and macOS branches run in tests on any machine with a fake.
//!
//! Files under folders the caller already holds (OBS's settings, our own) are
//! read and written with `std::fs` directly; tests point those at a temporary
//! folder.

use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Os {
    Windows,
    Linux,
    MacOs,
}

impl Os {
    pub fn current() -> Os {
        if cfg!(target_os = "windows") {
            Os::Windows
        } else if cfg!(target_os = "macos") {
            Os::MacOs
        } else {
            Os::Linux
        }
    }
}

/// A program to start and leave running.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Launch {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// The folder to start it in, when it matters.
    pub dir: Option<PathBuf>,
    /// Extra environment variables.
    pub env: Vec<(String, String)>,
}

/// What a helper command printed, and whether it reported success.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ran {
    pub ok: bool,
    pub out: String,
}

pub trait System: Send {
    fn os(&self) -> Os;
    fn env(&self, name: &str) -> Option<String>;
    fn is_file(&self, path: &Path) -> bool;
    /// Reads a small system file, such as one under `/proc`.
    fn read_text(&self, path: &Path) -> Option<String>;
    /// Runs a helper to the end. `None` when it could not be started at all,
    /// for instance because it is not installed.
    fn run(&self, program: &str, args: &[&str]) -> Option<Ran>;
    /// Starts a program and leaves it running. Answers its process id.
    fn start(&self, launch: &Launch) -> io::Result<u32>;
}

pub struct RealSystem;

impl System for RealSystem {
    fn os(&self) -> Os {
        Os::current()
    }

    fn env(&self, name: &str) -> Option<String> {
        std::env::var(name).ok()
    }

    fn is_file(&self, path: &Path) -> bool {
        path.is_file()
    }

    fn read_text(&self, path: &Path) -> Option<String> {
        std::fs::read_to_string(path).ok()
    }

    fn run(&self, program: &str, args: &[&str]) -> Option<Ran> {
        let output = quiet(Command::new(program).args(args)).stdin(Stdio::null()).output().ok()?;
        Some(Ran { ok: output.status.success(), out: String::from_utf8_lossy(&output.stdout).into_owned() })
    }

    fn start(&self, launch: &Launch) -> io::Result<u32> {
        let mut command = Command::new(&launch.program);
        command.args(&launch.args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        if let Some(dir) = &launch.dir {
            command.current_dir(dir);
        }
        for (name, value) in &launch.env {
            command.env(name, value);
        }
        let mut child = quiet(&mut command).spawn()?;
        let id = child.id();
        // Collect the exit status when it comes, so no dead process lingers.
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(id)
    }
}

/// On Windows, keeps helper commands from flashing a console window. The
/// value is `CREATE_NO_WINDOW` from the Win32 process creation flags.
#[cfg(windows)]
fn quiet(command: &mut Command) -> &mut Command {
    use std::os::windows::process::CommandExt;
    command.creation_flags(0x0800_0000)
}

#[cfg(not(windows))]
fn quiet(command: &mut Command) -> &mut Command {
    command
}

/// Finds a program by name in the folders listed in `PATH`.
pub fn find_in_path(sys: &dyn System, name: &str) -> Option<PathBuf> {
    let separator = if sys.os() == Os::Windows { ';' } else { ':' };
    let path = sys.env("PATH")?;
    path.split(separator).filter(|dir| !dir.is_empty()).map(|dir| Path::new(dir).join(name)).find(|file| sys.is_file(file))
}

#[cfg(test)]
pub mod fake {
    //! A pretend machine: a chosen system, variables, files and helper answers.

    use super::*;
    use std::collections::{HashMap, HashSet};
    use std::sync::{Arc, Mutex};

    type OnStart = Box<dyn Fn(&Launch) -> io::Result<u32> + Send>;
    type OnRun = Box<dyn Fn(&str) -> Option<Ran> + Send>;

    pub struct FakeSystem {
        os: Os,
        env: HashMap<String, String>,
        files: HashSet<String>,
        texts: HashMap<String, String>,
        runs: HashMap<String, Ran>,
        /// Every helper command that was run, as one line each.
        pub ran: Arc<Mutex<Vec<String>>>,
        /// Every program that was started.
        pub started: Arc<Mutex<Vec<Launch>>>,
        on_start: Option<OnStart>,
        on_run: Option<OnRun>,
    }

    /// Paths are compared with forward slashes, so Windows paths can be
    /// checked on a machine that joins with `/`.
    fn key(path: &Path) -> String {
        path.to_string_lossy().replace('\\', "/")
    }

    impl FakeSystem {
        pub fn new(os: Os) -> Self {
            FakeSystem {
                os,
                env: HashMap::new(),
                files: HashSet::new(),
                texts: HashMap::new(),
                runs: HashMap::new(),
                ran: Arc::default(),
                started: Arc::default(),
                on_start: None,
                on_run: None,
            }
        }

        pub fn with_env(mut self, name: &str, value: &str) -> Self {
            self.env.insert(name.into(), value.into());
            self
        }

        pub fn with_file(mut self, path: &str) -> Self {
            self.files.insert(key(Path::new(path)));
            self
        }

        pub fn with_text(mut self, path: &str, text: &str) -> Self {
            self.texts.insert(key(Path::new(path)), text.into());
            self
        }

        /// The answer to a helper command, given as the whole command line.
        pub fn with_run(mut self, line: &str, ok: bool, out: &str) -> Self {
            self.runs.insert(line.into(), Ran { ok, out: out.into() });
            self
        }

        /// Answers helper commands with a function of the whole command
        /// line, for helpers whose answers change (a pretend sound server).
        /// Lines it answers `None` to fall through to [`Self::with_run`].
        pub fn on_run(mut self, f: impl Fn(&str) -> Option<Ran> + Send + 'static) -> Self {
            self.on_run = Some(Box::new(f));
            self
        }

        /// What happens when a program is started.
        pub fn on_start(mut self, f: impl Fn(&Launch) -> io::Result<u32> + Send + 'static) -> Self {
            self.on_start = Some(Box::new(f));
            self
        }
    }

    impl System for FakeSystem {
        fn os(&self) -> Os {
            self.os
        }

        fn env(&self, name: &str) -> Option<String> {
            self.env.get(name).cloned()
        }

        fn is_file(&self, path: &Path) -> bool {
            self.files.contains(&key(path))
        }

        fn read_text(&self, path: &Path) -> Option<String> {
            self.texts.get(&key(path)).cloned()
        }

        fn run(&self, program: &str, args: &[&str]) -> Option<Ran> {
            let line = std::iter::once(program).chain(args.iter().copied()).collect::<Vec<_>>().join(" ");
            self.ran.lock().unwrap().push(line.clone());
            self.on_run.as_ref().and_then(|f| f(&line)).or_else(|| self.runs.get(&line).cloned())
        }

        fn start(&self, launch: &Launch) -> io::Result<u32> {
            self.started.lock().unwrap().push(launch.clone());
            match &self.on_start {
                Some(f) => f(launch),
                None => Ok(4242),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::FakeSystem;
    use super::*;

    #[test]
    fn finds_a_program_in_path() {
        let sys = FakeSystem::new(Os::Linux).with_env("PATH", "/usr/local/bin:/usr/bin").with_file("/usr/bin/obs");
        assert_eq!(find_in_path(&sys, "obs"), Some(PathBuf::from("/usr/bin/obs")));
        assert_eq!(find_in_path(&sys, "flatpak"), None);
    }

    #[test]
    fn the_real_system_runs_helpers_and_reports_missing_ones() {
        let sys = RealSystem;
        assert_eq!(sys.run("definitely-not-a-program-xyz", &[]), None);
        if sys.os() != Os::Windows {
            let ran = sys.run("sh", &["-c", "echo hello"]).unwrap();
            assert!(ran.ok);
            assert_eq!(ran.out.trim(), "hello");
            assert!(!sys.run("sh", &["-c", "exit 3"]).unwrap().ok);
        }
    }
}
