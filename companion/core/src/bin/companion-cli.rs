//! The companion without a window: the same flow, on the command line.
//! For tests that have no screen, and for finding out why something fails.
//!
//! ```text
//! companion-cli find-obs [--obs PATH]
//! companion-cli sound
//! companion-cli go-live --link LINK [--window TEXT] [--yes]
//!                       [--no-audio | --audio-app NAME]
//!                       [--obs PATH] [--for SECONDS] [--live-timeout SECONDS]
//! ```
//!
//! `go-live` asks before using a site for the first time unless `--yes` is
//! given, captures the first window whose name contains `--window` (or asks
//! which), and stays live until Enter is pressed, `--for` runs out, the
//! night ends or OBS closes.
//!
//! The game's sound is sent with the picture unless `--no-audio` is given.
//! On Linux the companion works out which application that is from the
//! window; `--audio-app` names it instead (a name from `companion-cli
//! sound`), and while live a number and Enter picks one from the list shown.
//!
//! `sound` (Linux) lists the applications playing sound, after putting
//! right whatever a run that crashed left behind, as every start does.

use companion_core::feed::{spawn, Input, Machine, Options, Seen, Status};
use companion_core::obs::picture::Picture;
use companion_core::link::looks_like_link;
use companion_core::obs::install::{find_obs, launch_command, obs_dirs, obs_is_running};
use companion_core::obs::wsconfig;
use companion_core::sound;
use companion_core::system::{Os, RealSystem, System};
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::mpsc;
use std::time::{Duration, Instant};

const USAGE: &str = "usage:\n  companion-cli find-obs [--obs PATH]\n  companion-cli sound\n  companion-cli go-live --link LINK [--window TEXT] [--yes] [--no-audio | --audio-app NAME] [--obs PATH] [--for SECONDS] [--live-timeout SECONDS]";

struct Args {
    command: String,
    link: Option<String>,
    window: Option<String>,
    yes: bool,
    audio: bool,
    audio_app: Option<String>,
    obs: Option<PathBuf>,
    run_for: Option<Duration>,
    live_timeout: Option<Duration>,
}

fn parse_args() -> Result<Args, String> {
    let mut words = std::env::args().skip(1);
    let command = words.next().ok_or("no command given")?;
    let mut args = Args { command, link: None, window: None, yes: false, audio: true, audio_app: None, obs: None, run_for: None, live_timeout: None };
    while let Some(word) = words.next() {
        let mut value = |name: &str| words.next().ok_or(format!("{name} needs a value"));
        let seconds = |text: String| text.parse::<u64>().map(Duration::from_secs).map_err(|_| format!("{text} is not a number of seconds"));
        match word.as_str() {
            "--link" => args.link = Some(value("--link")?),
            "--window" => args.window = Some(value("--window")?),
            "--obs" => args.obs = Some(PathBuf::from(value("--obs")?)),
            "--for" => args.run_for = Some(seconds(value("--for")?)?),
            "--live-timeout" => args.live_timeout = Some(seconds(value("--live-timeout")?)?),
            "--yes" => args.yes = true,
            "--no-audio" => args.audio = false,
            "--audio-app" => args.audio_app = Some(value("--audio-app")?),
            link if looks_like_link(link) => args.link = Some(link.to_string()),
            other => return Err(format!("unknown argument {other}")),
        }
    }
    Ok(args)
}

fn main() -> ExitCode {
    let args = match parse_args() {
        Ok(args) => args,
        Err(error) => {
            eprintln!("{error}\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    match args.command.as_str() {
        "find-obs" => find(&args),
        "sound" => sound_now(),
        "go-live" => go_live(args),
        _ => {
            eprintln!("{USAGE}");
            ExitCode::from(2)
        }
    }
}

/// Says what the companion can see of OBS, without changing anything.
fn find(args: &Args) -> ExitCode {
    let sys = RealSystem;
    let install = match find_obs(&sys, args.obs.as_deref()) {
        Ok(install) => install,
        Err(missing) => {
            eprintln!("{missing}");
            return ExitCode::FAILURE;
        }
    };
    let dirs = obs_dirs(&install.config_dir, install.version);
    let launch = launch_command(sys.os(), &install);
    println!("OBS:             {} ({:?})", install.program.display(), install.flavor);
    println!("version:         {}", install.version.map_or("not known until it runs".to_string(), |v| v.to_string()));
    println!("settings folder: {}", dirs.config.display());
    println!("profiles:        {}", dirs.profiles.display());
    println!("scenes:          {}", dirs.scenes.display());
    println!("running now:     {}", if obs_is_running(&sys) { "yes" } else { "no" });
    match wsconfig::read(&dirs, install.version) {
        Some(ws) => println!("WebSocket:       {}, port {}, password {}", if ws.enabled { "on" } else { "off" }, ws.port, if ws.password.is_some() { "set" } else { "none" }),
        None => println!("WebSocket:       never set up"),
    }
    println!("would start:     {} {}", launch.program.display(), launch.args.join(" "));
    ExitCode::SUCCESS
}

/// Says which applications are playing sound, after the clean-up that
/// every start of the companion does.
fn sound_now() -> ExitCode {
    let sys = RealSystem;
    if sys.os() != Os::Linux {
        println!("On this system OBS captures the game's sound by itself; there is nothing to list.");
        return ExitCode::SUCCESS;
    }
    if let Some(why) = sound::unavailable(&sys) {
        eprintln!("{why}");
        return ExitCode::FAILURE;
    }
    for line in sound::clean_up(&sys) {
        println!("put right: {line}");
    }
    let apps = sound::apps(&sound::streams(&sys).unwrap_or_default());
    println!("{} application(s) playing sound:", apps.len());
    for app in &apps {
        println!("  {app}");
    }
    ExitCode::SUCCESS
}

fn ask(question: &str) -> String {
    print!("{question} ");
    let _ = std::io::stdout().flush();
    let mut answer = String::new();
    let _ = std::io::stdin().lock().read_line(&mut answer);
    answer.trim().to_string()
}

fn go_live(args: Args) -> ExitCode {
    let Some(link) = args.link.clone() else {
        eprintln!("go-live needs --link\n{USAGE}");
        return ExitCode::from(2);
    };
    let mut options = Options { obs_path: args.obs.clone(), ..Options::default() };
    if let Some(patience) = args.live_timeout {
        options.live_patience = patience;
    }

    let (statuses, seen) = mpsc::channel::<Status>();
    let machine = Machine::new(Box::new(RealSystem), options, move |status| {
        let _ = statuses.send(status.clone());
    });
    for line in machine.recovered() {
        println!("put right after a run that did not end properly: {line}");
    }
    let handle = spawn(machine, Duration::from_secs(2));
    handle.send(Input::Link(link));

    // Enter stops the feed; a number and Enter picks whose sound to send.
    let (keys, typed) = mpsc::channel::<String>();
    let mut live_since: Option<Instant> = None;
    let mut last_health = Instant::now() - Duration::from_secs(60);
    // What was last said about the sound, to say it again only when it changes.
    let mut sound_said: Option<(bool, Vec<String>)> = None;
    let mut picture_said: Option<Seen> = None;

    loop {
        let line = if live_since.is_some() { typed.try_recv().ok() } else { None };
        let picked = line.as_ref().and_then(|line| line.trim().parse::<usize>().ok()).and_then(|n| sound_said.as_ref()?.1.get(n.wrapping_sub(1)).cloned());
        if let Some(app) = picked {
            println!("sending the sound of \"{app}\"");
            handle.send(Input::SoundApp(app));
        } else if live_since.is_some() && (line.is_some() || args.run_for.is_some_and(|d| live_since.unwrap().elapsed() >= d)) {
            println!("stopping");
            handle.send(Input::Stop);
            live_since = None;
        }
        let status = match seen.recv_timeout(Duration::from_millis(200)) {
            Ok(status) => status,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => return ExitCode::FAILURE,
        };
        match status {
            Status::Idle => {
                println!("not going ahead");
                return ExitCode::FAILURE;
            }
            Status::ConfirmSite { host, origin } => {
                let yes = args.yes || {
                    println!("This link is for the site {host} ({origin}).");
                    matches!(ask("Send your game to this site? [y/N]").to_lowercase().as_str(), "y" | "yes")
                };
                if args.yes {
                    println!("site {host} approved (--yes)");
                }
                handle.send(Input::Confirm(yes));
            }
            Status::Working { step, .. } => println!("… {step:?}"),
            Status::Choose { feed, targets, audio_note } => {
                println!("feed \"{}\" for {} on {}", feed.label, feed.owner_name, feed.site_host);
                if let Some(note) = &audio_note {
                    println!("note: {note}");
                }
                println!("{} window(s):", targets.len());
                for (index, target) in targets.iter().enumerate() {
                    println!("  {}. {}", index + 1, target.label);
                }
                let chosen = match &args.window {
                    Some(text) => targets.iter().find(|t| t.label.to_lowercase().contains(&text.to_lowercase())),
                    None => ask("which number? (anything else cancels)").parse::<usize>().ok().and_then(|n| targets.get(n.wrapping_sub(1))),
                };
                match chosen {
                    Some(target) => {
                        println!("capturing \"{}\"", target.label);
                        handle.send(Input::Pick { value: target.value.clone(), audio: args.audio, sound_app: args.audio_app.clone() });
                    }
                    None => {
                        println!("no window chosen{}", args.window.as_ref().map(|w| format!(" (none contains \"{w}\")")).unwrap_or_default());
                        handle.send(Input::Stop);
                    }
                }
            }
            Status::Live { feed, target, audio, audio_note, sound_apps, picture, health } => {
                // What OBS has of the picture, said when it changes.
                if picture_said.as_ref() != Some(&picture) {
                    let state = match picture.state {
                        Some(Picture::Showing) if picture.moving => "showing, and it moves",
                        Some(Picture::Showing) => "showing",
                        Some(Picture::Black) => "black",
                        Some(Picture::None) => "none",
                        None => "OBS does not say",
                    };
                    println!("picture: {state}");
                    if let Some(note) = picture.note.as_ref().filter(|note| picture_said.as_ref().and_then(|said| said.note.as_ref()) != Some(note)) {
                        println!("picture: {note}");
                    }
                    picture_said = Some(picture);
                }
                if live_since.is_none() {
                    println!("LIVE: \"{target}\" as \"{}\", {}", feed.label, if audio { "with the game's sound" } else { "picture only" });
                    println!("press Enter to stop");
                    live_since = Some(Instant::now());
                    sound_said = Some((audio, Vec::new()));
                    let keys = keys.clone();
                    std::thread::spawn(move || {
                        let mut line = String::new();
                        while std::io::stdin().lock().read_line(&mut line).is_ok_and(|n| n > 0) {
                            if keys.send(std::mem::take(&mut line)).is_err() {
                                break;
                            }
                        }
                    });
                }
                if sound_said.as_ref() != Some(&(audio, sound_apps.clone())) {
                    if audio {
                        println!("sound: the game's sound is being sent");
                    } else if let Some(note) = &audio_note {
                        println!("sound: {note}");
                        for (index, app) in sound_apps.iter().enumerate() {
                            println!("  {}. {app}", index + 1);
                        }
                        if !sound_apps.is_empty() {
                            println!("type a number and Enter to send that application's sound (or start with --audio-app NAME)");
                        }
                    }
                    sound_said = Some((audio, sound_apps));
                }
                if last_health.elapsed() >= Duration::from_secs(4) {
                    last_health = Instant::now();
                    println!(
                        "  {} · {} kbit/s · {} of {} frames dropped · {}s",
                        if health.connected { "connected" } else { "reconnecting" },
                        health.bitrate_kbps,
                        health.dropped_frames,
                        health.total_frames,
                        health.seconds
                    );
                }
            }
            Status::Ended { message, .. } => {
                println!("ended: {message}");
                handle.finish();
                return ExitCode::SUCCESS;
            }
            Status::Failed { message } => {
                eprintln!("failed: {message}");
                handle.finish();
                return ExitCode::FAILURE;
            }
        }
    }
}
