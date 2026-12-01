//! Finding OBS on this machine, and starting and stopping it.
//!
//! Windows comes first because most players are on it, then Linux (a normal
//! install and the Flatpak `com.obsproject.Studio`), then macOS.

use super::{ini, Version, OLDEST_OBS};
use crate::system::{find_in_path, Launch, Os, System};
use crate::OBS_NAME;
use std::fmt;
use std::path::{Path, PathBuf};

pub const FLATPAK_ID: &str = "com.obsproject.Studio";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Flavor {
    /// A normal install: `obs64.exe`, `/usr/bin/obs`, `OBS.app`.
    Native,
    /// The Flatpak build on Linux.
    Flatpak,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObsInstall {
    pub flavor: Flavor,
    /// The program itself; for Flatpak the `flatpak` command; on macOS the
    /// `OBS.app` bundle.
    pub program: PathBuf,
    /// Read before starting OBS when the system can tell us. The WebSocket
    /// connection reports it again later, for certain.
    pub version: Option<Version>,
    /// OBS's settings folder (`…/obs-studio`).
    pub config_dir: PathBuf,
}

/// OBS is not installed, or is too old. `how` says what to do about it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObsMissing {
    pub message: String,
    pub how: String,
}

impl fmt::Display for ObsMissing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} {}", self.message, self.how)
    }
}

impl std::error::Error for ObsMissing {}

fn how_to_get(os: Os) -> String {
    match os {
        Os::Windows | Os::MacOs => "Install OBS Studio from https://obsproject.com/download and press the button on the room page again.".into(),
        // The Ubuntu 24.04 PPA build has no WHIP; the Flatpak does (OBS's
        // WHIP guide, obsproject.com/kb/whip-streaming-guide).
        Os::Linux => format!("Install it with `flatpak install flathub {FLATPAK_ID}`, or your distribution's `obs-studio` package if it is version 30 or newer, and press the button on the room page again."),
    }
}

/// Finds OBS. `chosen` is a path the person set by hand; it wins.
pub fn find_obs(sys: &dyn System, chosen: Option<&Path>) -> Result<ObsInstall, ObsMissing> {
    let os = sys.os();
    let found = match chosen {
        Some(path) => chosen_install(sys, path),
        None => match os {
            Os::Windows => find_on_windows(sys),
            Os::Linux => find_on_linux(sys),
            Os::MacOs => find_on_macos(sys),
        },
    };
    let install = found.ok_or_else(|| ObsMissing { message: "OBS Studio was not found on this computer.".into(), how: how_to_get(os) })?;
    match install.version {
        Some(version) if version < OLDEST_OBS => Err(ObsMissing {
            message: format!("OBS Studio {version} is installed, but version {} or newer is needed.", OLDEST_OBS.major),
            how: how_to_get(os).replacen("Install", "Update", 1),
        }),
        _ => Ok(install),
    }
}

fn chosen_install(sys: &dyn System, path: &Path) -> Option<ObsInstall> {
    let is_app = path.extension().is_some_and(|e| e == "app");
    if !is_app && !sys.is_file(path) {
        return None;
    }
    let version = match sys.os() {
        Os::Windows => windows_version(sys),
        Os::Linux => version_from_program(sys, path),
        Os::MacOs => version_from_program(sys, &path.join("Contents/MacOS/OBS")),
    };
    Some(ObsInstall { flavor: Flavor::Native, program: path.to_path_buf(), version, config_dir: config_dir(sys, Flavor::Native) })
}

// ---------------------------------------------------------------- Windows

/// The installer records where it put OBS in the registry:
/// `HKLM\Software\OBS Studio` (default value) and the version under
/// `…\CurrentVersion\Uninstall\OBS Studio` as `DisplayVersion`. Read from
/// `UI/installer/mp-installer.nsi` in obs-studio 27.2.4; newer installers are
/// built elsewhere and were not read, so the usual folders are tried too.
/// The installer is a 32-bit program, so both registry views are asked.
fn find_on_windows(sys: &dyn System) -> Option<ObsInstall> {
    let mut folders: Vec<PathBuf> = Vec::new();
    for view in ["/reg:64", "/reg:32"] {
        if let Some(dir) = sys.run("reg", &["query", "HKLM\\SOFTWARE\\OBS Studio", "/ve", view]).filter(|r| r.ok).and_then(|r| reg_value(&r.out)) {
            folders.push(PathBuf::from(dir));
        }
    }
    for variable in ["ProgramFiles", "ProgramW6432"] {
        if let Some(dir) = sys.env(variable) {
            folders.push(Path::new(&dir).join("obs-studio"));
        }
    }
    // Steam's copy of OBS, in Steam's default library.
    if let Some(dir) = sys.env("ProgramFiles(x86)") {
        folders.push(Path::new(&dir).join("Steam").join("steamapps").join("common").join("OBS Studio"));
    }
    let program = folders.into_iter().map(|dir| dir.join("bin").join("64bit").join("obs64.exe")).find(|exe| sys.is_file(exe))?;
    Some(ObsInstall { flavor: Flavor::Native, program, version: windows_version(sys), config_dir: config_dir(sys, Flavor::Native) })
}

/// `obs64.exe --version` prints nothing useful on Windows (the knowledge
/// base marks it "not available on Windows"), so the installer's registry
/// entry is the only source before OBS is running.
fn windows_version(sys: &dyn System) -> Option<Version> {
    ["/reg:64", "/reg:32"].iter().find_map(|view| {
        let key = "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OBS Studio";
        let ran = sys.run("reg", &["query", key, "/v", "DisplayVersion", view]).filter(|r| r.ok)?;
        Version::find_in(&reg_value(&ran.out)?)
    })
}

/// The value from `reg query` output, e.g.
/// `    (Default)    REG_SZ    C:\Program Files\obs-studio`. The name of the
/// default value is translated on non-English Windows; `REG_SZ` is not.
fn reg_value(output: &str) -> Option<String> {
    output.lines().find_map(|line| line.split_once("REG_SZ")).map(|(_, value)| value.trim().to_string()).filter(|v| !v.is_empty())
}

// ------------------------------------------------------------------ Linux

/// Where distributions put OBS's plugins. `obs-webrtc.so` is the WHIP
/// output; a build without it (Ubuntu 24.04's PPA) cannot send to the room.
const LINUX_PLUGIN_DIRS: [&str; 5] = [
    "/usr/lib/obs-plugins",
    "/usr/lib64/obs-plugins",
    "/usr/lib/x86_64-linux-gnu/obs-plugins",
    "/usr/lib/aarch64-linux-gnu/obs-plugins",
    "/usr/local/lib/obs-plugins",
];

fn find_on_linux(sys: &dyn System) -> Option<ObsInstall> {
    let native = find_in_path(sys, "obs").map(|program| {
        let version = version_from_program(sys, &program);
        ObsInstall { flavor: Flavor::Native, program, version, config_dir: config_dir(sys, Flavor::Native) }
    });
    let native_has_whip = LINUX_PLUGIN_DIRS.iter().any(|dir| sys.is_file(&Path::new(dir).join("obs-webrtc.so")));
    let new_enough = |install: &ObsInstall| install.version.is_none_or(|v| v >= OLDEST_OBS);

    // A normal install that can do WHIP is the simplest thing to drive.
    if let Some(install) = native.as_ref().filter(|i| native_has_whip && new_enough(i)) {
        return Some(install.clone());
    }
    let flatpak = find_in_path(sys, "flatpak").and_then(|program| {
        let info = sys.run("flatpak", &["info", FLATPAK_ID]).filter(|r| r.ok)?;
        let version = info.out.lines().find_map(|line| line.trim().strip_prefix("Version:")).and_then(Version::find_in);
        Some(ObsInstall { flavor: Flavor::Flatpak, program, version, config_dir: config_dir(sys, Flavor::Flatpak) })
    });
    // Otherwise whatever there is; OBS itself says later if WHIP is missing.
    flatpak.or(native)
}

/// `obs --version` prints `OBS Studio - 33.0.3 (linux)` (`obs-main.cpp`).
fn version_from_program(sys: &dyn System, program: &Path) -> Option<Version> {
    let ran = sys.run(&program.to_string_lossy(), &["--version"]).filter(|r| r.ok)?;
    Version::find_in(&ran.out)
}

// ------------------------------------------------------------------ macOS

fn find_on_macos(sys: &dyn System) -> Option<ObsInstall> {
    let home = sys.env("HOME").unwrap_or_default();
    let apps = [PathBuf::from("/Applications/OBS.app"), Path::new(&home).join("Applications/OBS.app")];
    let program = apps.into_iter().find(|app| sys.is_file(&app.join("Contents/MacOS/OBS")))?;
    let version = version_from_program(sys, &program.join("Contents/MacOS/OBS"));
    Some(ObsInstall { flavor: Flavor::Native, program, version, config_dir: config_dir(sys, Flavor::Native) })
}

// ------------------------------------------------------- settings folders

/// OBS's settings folder. From `os_get_config_path` in libobs
/// (`util/platform-nix.c`, `platform-windows.c`, `platform-cocoa.m`):
/// `$XDG_CONFIG_HOME` or `~/.config` on Linux, `%APPDATA%` on Windows,
/// `~/Library/Application Support` on macOS, each with `obs-studio` added.
/// A Flatpak app's `XDG_CONFIG_HOME` is `~/.var/app/<id>/config`.
/// Portable mode (`--portable`) keeps settings next to the program and is
/// not supported here.
pub fn config_dir(sys: &dyn System, flavor: Flavor) -> PathBuf {
    let home = || PathBuf::from(sys.env("HOME").unwrap_or_else(|| ".".into()));
    let base = match (sys.os(), flavor) {
        (Os::Windows, _) => PathBuf::from(sys.env("APPDATA").unwrap_or_else(|| ".".into())),
        (Os::MacOs, _) => home().join("Library/Application Support"),
        (Os::Linux, Flavor::Flatpak) => home().join(".var/app").join(FLATPAK_ID).join("config"),
        (Os::Linux, Flavor::Native) => match sys.env("XDG_CONFIG_HOME").filter(|d| !d.is_empty()) {
            Some(dir) => PathBuf::from(dir),
            None => home().join(".config"),
        },
    };
    base.join("obs-studio")
}

/// The folders and files inside OBS's settings that the companion uses.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObsDirs {
    pub config: PathBuf,
    /// One folder per profile.
    pub profiles: PathBuf,
    /// One `.json` file per scene collection.
    pub scenes: PathBuf,
    pub global_ini: PathBuf,
    /// Where OBS keeps "which profile is selected" and "has the first-run
    /// wizard been shown": `user.ini` from OBS 31, `global.ini` before.
    pub user_ini: PathBuf,
}

/// OBS 31 split `global.ini` into `global.ini` and `user.ini`, and lets the
/// person move profiles, scene collections and `user.ini` elsewhere with
/// `[Locations]` in `global.ini` (`OBSApp::InitGlobalConfig`). A location is
/// used only if the folder exists, as OBS does.
pub fn obs_dirs(config: &Path, version: Option<Version>) -> ObsDirs {
    let global_ini = config.join("global.ini");
    let global = std::fs::read_to_string(&global_ini).unwrap_or_default();
    let located = |key: &str| -> PathBuf {
        ini::get(&global, "Locations", key)
            .map(PathBuf::from)
            .filter(|dir| !dir.as_os_str().is_empty() && dir.is_dir())
            .map(|dir| dir.join("obs-studio"))
            .unwrap_or_else(|| config.to_path_buf())
    };
    let user_ini_31 = located("Configuration").join("user.ini");
    let user_ini = match version {
        Some(v) if v < Version::new(31, 0, 0) => global_ini.clone(),
        Some(_) => user_ini_31,
        // Not known: an existing file says which kind of OBS wrote it.
        None if !user_ini_31.is_file() && global_ini.is_file() && ini::get(&global, "Basic", "Profile").is_some() => global_ini.clone(),
        None => user_ini_31,
    };
    ObsDirs {
        profiles: located("Profiles").join("basic").join("profiles"),
        scenes: located("SceneCollections").join("basic").join("scenes"),
        config: config.to_path_buf(),
        global_ini,
        user_ini,
    }
}

// ------------------------------------------------- starting and stopping

/// The command that starts OBS on the companion's profile and collection,
/// out of the way in the tray.
///
/// The parameters are from `obs-main.cpp` and obsproject.com/kb/launch-parameters:
/// `--profile` and `--collection` take the names shown in OBS (not folder
/// names), `--minimize-to-tray` hides the window when a tray exists,
/// `--disable-updater` and `--disable-missing-files-check` keep two dialogs
/// from opening on a window nobody is looking at.
///
/// `--startstreaming` is deliberately not used: the stream is started over
/// the WebSocket once a window is picked, so an empty scene is never sent.
pub fn launch_command(os: Os, install: &ObsInstall) -> Launch {
    let obs_args: Vec<String> =
        ["--profile", OBS_NAME, "--collection", OBS_NAME, "--minimize-to-tray", "--disable-updater", "--disable-missing-files-check"]
            .iter()
            .map(|s| s.to_string())
            .collect();
    match (os, install.flavor) {
        // The knowledge base: the working folder "must point to the folder
        // where obs64.exe is located".
        (Os::Windows, _) => Launch { program: install.program.clone(), args: obs_args, dir: install.program.parent().map(Path::to_path_buf), env: vec![] },
        // Through `open`, as the knowledge base does, so macOS treats OBS as
        // its own app when it asks for screen recording permission. Started
        // as our child, the permission prompt could name the companion.
        (Os::MacOs, _) => {
            let mut args = vec!["-a".to_string(), install.program.to_string_lossy().into_owned(), "--args".to_string()];
            args.extend(obs_args);
            Launch { program: PathBuf::from("open"), args, dir: None, env: vec![] }
        }
        // OBS only offers its window list (`xcomposite_input`) when Qt runs
        // on X11 (`plugins/linux-capture/linux-capture.c`). On a Wayland
        // desktop that means asking Qt for X11, which reaches games through
        // XWayland. The Flatpak only gets an X11 socket when there is no
        // Wayland (`--socket=fallback-x11` in its manifest), so it is given
        // one outright.
        (Os::Linux, Flavor::Flatpak) => {
            let mut args: Vec<String> = ["run", "--socket=x11", "--env=QT_QPA_PLATFORM=xcb", FLATPAK_ID].iter().map(|s| s.to_string()).collect();
            args.extend(obs_args);
            Launch { program: install.program.clone(), args, dir: None, env: vec![] }
        }
        (Os::Linux, Flavor::Native) => {
            Launch { program: install.program.clone(), args: obs_args, dir: None, env: vec![("QT_QPA_PLATFORM".into(), "xcb".into())] }
        }
    }
}

/// Whether an OBS is running right now.
pub fn obs_is_running(sys: &dyn System) -> bool {
    match sys.os() {
        // OBS on Linux marks itself with a socket named `/com/obsproject …`
        // (`CheckIfAlreadyRunning` in `frontend/utility/platform-x11.cpp`).
        // The Flatpak shares the network, so its socket shows up here too.
        Os::Linux => sys.read_text(Path::new("/proc/net/unix")).is_some_and(|sockets| sockets.contains("@/com/obsproject")),
        Os::Windows => sys.run("tasklist", &["/FI", "IMAGENAME eq obs64.exe", "/NH"]).is_some_and(|r| r.out.to_lowercase().contains("obs64.exe")),
        Os::MacOs => sys.run("pgrep", &["-x", "OBS"]).is_some_and(|r| r.ok),
    }
}

/// Asks the OBS we started to close, the polite way. Killing it outright
/// would leave OBS's crash marker behind, and its next start would open on a
/// "did not shut down properly" dialog (`CrashHandler.cpp`).
///
/// On Linux and macOS OBS closes cleanly on SIGTERM (`obs-main.cpp` installs
/// handlers for SIGINT and SIGTERM). On Windows `taskkill` without `/F`
/// sends the window a close message.
pub fn ask_obs_to_quit(sys: &dyn System, install: &ObsInstall, pid: Option<u32>) {
    match (sys.os(), install.flavor, pid) {
        (Os::Windows, _, _) => sys.run("taskkill", &["/IM", "obs64.exe"]),
        (Os::MacOs, _, _) => sys.run("pkill", &["-TERM", "-x", "OBS"]),
        (Os::Linux, Flavor::Native, Some(pid)) => sys.run("kill", &["-TERM", &pid.to_string()]),
        // For the Flatpak the process we started is `flatpak run`, not OBS.
        (Os::Linux, _, _) => sys.run("pkill", &["-TERM", "-x", "obs"]),
    };
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::system::fake::FakeSystem;
    use crate::testkit::temp_dir;

    fn slashes(path: &Path) -> String {
        path.to_string_lossy().replace('\\', "/")
    }

    #[test]
    fn windows_from_the_registry() {
        let sys = FakeSystem::new(Os::Windows)
            .with_env("APPDATA", "C:/Users/sam/AppData/Roaming")
            .with_run("reg query HKLM\\SOFTWARE\\OBS Studio /ve /reg:32", true, "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\OBS Studio\r\n    (Default)    REG_SZ    D:/Tools/obs-studio\r\n\r\n")
            .with_run(
                "reg query HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OBS Studio /v DisplayVersion /reg:32",
                true,
                "\r\nHKEY_LOCAL_MACHINE\\…\\OBS Studio\r\n    DisplayVersion    REG_SZ    33.0.3\r\n",
            )
            .with_file("D:/Tools/obs-studio/bin/64bit/obs64.exe");
        let install = find_obs(&sys, None).unwrap();
        assert_eq!(slashes(&install.program), "D:/Tools/obs-studio/bin/64bit/obs64.exe");
        assert_eq!(install.version, Some(Version::new(33, 0, 3)));
        assert_eq!(slashes(&install.config_dir), "C:/Users/sam/AppData/Roaming/obs-studio");

        let launch = launch_command(Os::Windows, &install);
        assert_eq!(slashes(launch.dir.as_deref().unwrap()), "D:/Tools/obs-studio/bin/64bit");
        assert_eq!(launch.args[..4], ["--profile", "Smash Clips", "--collection", "Smash Clips"]);
        assert!(launch.args.contains(&"--minimize-to-tray".to_string()));
        assert!(!launch.args.contains(&"--startstreaming".to_string()));
    }

    #[test]
    fn windows_from_the_usual_folder_when_the_registry_says_nothing() {
        let sys = FakeSystem::new(Os::Windows)
            .with_env("APPDATA", "C:/Users/sam/AppData/Roaming")
            .with_env("ProgramFiles", "C:/Program Files")
            .with_file("C:/Program Files/obs-studio/bin/64bit/obs64.exe");
        let install = find_obs(&sys, None).unwrap();
        assert_eq!(slashes(&install.program), "C:/Program Files/obs-studio/bin/64bit/obs64.exe");
        assert_eq!(install.version, None);
    }

    #[test]
    fn says_how_to_get_obs_when_there_is_none() {
        let missing = find_obs(&FakeSystem::new(Os::Windows), None).unwrap_err();
        assert!(missing.how.contains("https://obsproject.com/download"));
        let missing = find_obs(&FakeSystem::new(Os::Linux).with_env("PATH", "/usr/bin"), None).unwrap_err();
        assert!(missing.how.contains("flatpak install flathub com.obsproject.Studio"));
        let missing = find_obs(&FakeSystem::new(Os::MacOs).with_env("HOME", "/Users/sam"), None).unwrap_err();
        assert!(missing.message.contains("not found"));
    }

    #[test]
    // Unix paths: on a Windows host the joined paths get backslashes.
    #[cfg(not(windows))]
    fn refuses_an_obs_older_than_30() {
        let sys = FakeSystem::new(Os::Linux)
            .with_env("PATH", "/usr/bin")
            .with_env("HOME", "/home/sam")
            .with_file("/usr/bin/obs")
            .with_run("/usr/bin/obs --version", true, "OBS Studio - 29.1.3 (linux)\n");
        let missing = find_obs(&sys, None).unwrap_err();
        assert!(missing.message.contains("29.1.3"), "{}", missing.message);
        assert!(missing.how.starts_with("Update"));
    }

    #[test]
    // Unix paths: on a Windows host the joined paths get backslashes.
    #[cfg(not(windows))]
    fn linux_prefers_a_normal_install_that_has_whip() {
        let sys = FakeSystem::new(Os::Linux)
            .with_env("PATH", "/usr/local/bin:/usr/bin")
            .with_env("HOME", "/home/sam")
            .with_file("/usr/bin/obs")
            .with_file("/usr/bin/flatpak")
            .with_file("/usr/lib/obs-plugins/obs-webrtc.so")
            .with_run("/usr/bin/obs --version", true, "OBS Studio - 33.0.3 (linux)\n")
            .with_run("flatpak info com.obsproject.Studio", true, "OBS Studio - Live streaming\n\n          ID: com.obsproject.Studio\n     Version: 32.0.1\n");
        let install = find_obs(&sys, None).unwrap();
        assert_eq!(install.flavor, Flavor::Native);
        assert_eq!(install.version, Some(Version::new(33, 0, 3)));
        assert_eq!(install.config_dir, PathBuf::from("/home/sam/.config/obs-studio"));

        let launch = launch_command(Os::Linux, &install);
        assert_eq!(launch.program, PathBuf::from("/usr/bin/obs"));
        assert_eq!(launch.env, vec![("QT_QPA_PLATFORM".to_string(), "xcb".to_string())]);
    }

    #[test]
    fn linux_uses_the_flatpak_when_the_normal_install_has_no_whip() {
        let sys = FakeSystem::new(Os::Linux)
            .with_env("PATH", "/usr/bin")
            .with_env("HOME", "/home/sam")
            .with_file("/usr/bin/obs")
            .with_file("/usr/bin/flatpak")
            .with_run("/usr/bin/obs --version", true, "OBS Studio - 30.0.2 (linux)\n")
            .with_run("flatpak info com.obsproject.Studio", true, "     Version: 33.0.3\n");
        let install = find_obs(&sys, None).unwrap();
        assert_eq!(install.flavor, Flavor::Flatpak);
        assert_eq!(install.version, Some(Version::new(33, 0, 3)));
        assert_eq!(install.config_dir, PathBuf::from("/home/sam/.var/app/com.obsproject.Studio/config/obs-studio"));

        let launch = launch_command(Os::Linux, &install);
        assert_eq!(launch.program, PathBuf::from("/usr/bin/flatpak"));
        assert_eq!(launch.args[..4], ["run", "--socket=x11", "--env=QT_QPA_PLATFORM=xcb", "com.obsproject.Studio"]);
        assert_eq!(launch.args[4], "--profile");
    }

    #[test]
    fn linux_honours_xdg_config_home() {
        let sys = FakeSystem::new(Os::Linux).with_env("HOME", "/home/sam").with_env("XDG_CONFIG_HOME", "/data/config");
        assert_eq!(config_dir(&sys, Flavor::Native), PathBuf::from("/data/config/obs-studio"));
        // The Flatpak has its own, whatever the host's variable says.
        assert_eq!(config_dir(&sys, Flavor::Flatpak), PathBuf::from("/home/sam/.var/app/com.obsproject.Studio/config/obs-studio"));
    }

    #[test]
    // Unix paths: on a Windows host the joined paths get backslashes.
    #[cfg(not(windows))]
    fn macos_from_applications() {
        let sys = FakeSystem::new(Os::MacOs)
            .with_env("HOME", "/Users/sam")
            .with_file("/Applications/OBS.app/Contents/MacOS/OBS")
            .with_run("/Applications/OBS.app/Contents/MacOS/OBS --version", true, "OBS Studio - 32.0.4 (mac)\n");
        let install = find_obs(&sys, None).unwrap();
        assert_eq!(install.program, PathBuf::from("/Applications/OBS.app"));
        assert_eq!(install.version, Some(Version::new(32, 0, 4)));
        assert_eq!(install.config_dir, PathBuf::from("/Users/sam/Library/Application Support/obs-studio"));

        let launch = launch_command(Os::MacOs, &install);
        assert_eq!(launch.program, PathBuf::from("open"));
        assert_eq!(launch.args[..3], ["-a", "/Applications/OBS.app", "--args"]);
    }

    #[test]
    fn a_path_chosen_by_hand_wins() {
        let sys = FakeSystem::new(Os::Linux)
            .with_env("PATH", "/usr/bin")
            .with_env("HOME", "/home/sam")
            .with_file("/usr/bin/obs")
            .with_file("/opt/obs/bin/obs")
            .with_run("/opt/obs/bin/obs --version", true, "OBS Studio - 31.1.0 (linux)");
        let install = find_obs(&sys, Some(Path::new("/opt/obs/bin/obs"))).unwrap();
        assert_eq!(install.program, PathBuf::from("/opt/obs/bin/obs"));
        assert_eq!(install.version, Some(Version::new(31, 1, 0)));
        assert!(find_obs(&sys, Some(Path::new("/nowhere/obs"))).is_err());
    }

    #[test]
    fn knows_whether_obs_is_running() {
        let linux = FakeSystem::new(Os::Linux).with_text("/proc/net/unix", "0000: 00000002 00000000 00000000 0002 01 12345 @/com/obsproject 4242 33.0.3\n");
        assert!(obs_is_running(&linux));
        let linux_idle = FakeSystem::new(Os::Linux).with_text("/proc/net/unix", "0000: 00000002 00000000 00010000 0001 01 999 /run/dbus/system_bus_socket\n");
        assert!(!obs_is_running(&linux_idle));

        let windows = FakeSystem::new(Os::Windows).with_run("tasklist /FI IMAGENAME eq obs64.exe /NH", true, "obs64.exe   1234 Console   1   250,000 K\r\n");
        assert!(obs_is_running(&windows));
        let windows_idle = FakeSystem::new(Os::Windows).with_run("tasklist /FI IMAGENAME eq obs64.exe /NH", true, "INFO: No tasks are running which match the specified criteria.\r\n");
        assert!(!obs_is_running(&windows_idle));

        assert!(obs_is_running(&FakeSystem::new(Os::MacOs).with_run("pgrep -x OBS", true, "812\n")));
        assert!(!obs_is_running(&FakeSystem::new(Os::MacOs).with_run("pgrep -x OBS", false, "")));
    }

    #[test]
    fn asks_obs_to_quit_without_killing_it() {
        let install = |flavor| ObsInstall { flavor, program: PathBuf::from("obs"), version: None, config_dir: PathBuf::from("x") };
        let ran = |sys: FakeSystem, flavor, pid| {
            ask_obs_to_quit(&sys, &install(flavor), pid);
            let lines = sys.ran.lock().unwrap().clone();
            lines.join(";")
        };
        assert_eq!(ran(FakeSystem::new(Os::Linux), Flavor::Native, Some(77)), "kill -TERM 77");
        assert_eq!(ran(FakeSystem::new(Os::Linux), Flavor::Flatpak, Some(77)), "pkill -TERM -x obs");
        assert_eq!(ran(FakeSystem::new(Os::MacOs), Flavor::Native, None), "pkill -TERM -x OBS");
        assert_eq!(ran(FakeSystem::new(Os::Windows), Flavor::Native, Some(5)), "taskkill /IM obs64.exe");
    }

    #[test]
    fn folders_follow_the_version_and_moved_locations() {
        let config = temp_dir("obs-dirs").join("obs-studio");
        std::fs::create_dir_all(&config).unwrap();
        let new = obs_dirs(&config, Some(Version::new(33, 0, 3)));
        assert_eq!(new.user_ini, config.join("user.ini"));
        assert_eq!(new.profiles, config.join("basic").join("profiles"));
        assert_eq!(new.scenes, config.join("basic").join("scenes"));
        let old = obs_dirs(&config, Some(Version::new(30, 1, 2)));
        assert_eq!(old.user_ini, config.join("global.ini"));

        // Version not known: the file that names a profile decides.
        std::fs::write(config.join("global.ini"), "[Basic]\nProfile=Untitled\n").unwrap();
        assert_eq!(obs_dirs(&config, None).user_ini, config.join("global.ini"));
        std::fs::write(config.join("user.ini"), "[Basic]\nProfile=Untitled\n").unwrap();
        assert_eq!(obs_dirs(&config, None).user_ini, config.join("user.ini"));

        // Profiles moved to another drive.
        let moved = temp_dir("obs-moved");
        std::fs::write(config.join("global.ini"), format!("[Locations]\nProfiles={}\nSceneCollections=/does/not/exist\n", moved.display())).unwrap();
        let dirs = obs_dirs(&config, Some(Version::new(33, 0, 3)));
        assert_eq!(dirs.profiles, moved.join("obs-studio").join("basic").join("profiles"));
        assert_eq!(dirs.scenes, config.join("basic").join("scenes"));
    }
}
