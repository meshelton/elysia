//! The companion's window: a thin shell around `companion_core`.
//!
//! Everything that decides anything is in the core's state machine. This
//! file passes it what happens (a link was opened, a button was pressed) and
//! shows the page whatever status comes back.
//!
//! How a link gets here:
//!
//! - Windows and Linux start the program with the link as an argument. If
//!   the companion is already open, the single-instance plugin hands the new
//!   arguments to the open one and the second copy exits.
//! - macOS delivers the link to the running app as an event, which the
//!   deep-link plugin passes on.
//!
//! The installer registers the `smashclips://` scheme (see `tauri.conf.json`).
//! Run from a folder without installing, `smashclips-companion --register`
//! registers it for this user.

// No console window behind the app on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use companion_core::feed::{spawn, Handle, Input, Machine, Options, Status};
use companion_core::link::looks_like_link;
use companion_core::system::RealSystem;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};
use tauri_plugin_deep_link::DeepLinkExt;

struct Companion {
    /// The state machine's thread. Taken out when the app exits.
    feed: Mutex<Option<Handle>>,
    /// The latest status, for a page that has just loaded.
    status: Arc<Mutex<Status>>,
}

fn send(app: &AppHandle, input: Input) {
    if let Some(feed) = app.state::<Companion>().feed.lock().unwrap().as_ref() {
        feed.send(input);
    }
}

fn links_in(args: &[String]) -> impl Iterator<Item = &String> {
    args.iter().filter(|arg| looks_like_link(arg))
}

#[tauri::command]
fn status(companion: State<Companion>) -> Status {
    companion.status.lock().unwrap().clone()
}

/// A link pasted into the page, for when the browser could not open it.
#[tauri::command]
fn open_link(app: AppHandle, link: String) {
    send(&app, Input::Link(link));
}

#[tauri::command]
fn confirm_site(app: AppHandle, yes: bool) {
    send(&app, Input::Confirm(yes));
}

#[tauri::command]
fn refresh(app: AppHandle) {
    send(&app, Input::Refresh);
}

#[tauri::command]
fn pick(app: AppHandle, value: serde_json::Value, audio: bool) {
    send(&app, Input::Pick { value, audio, sound_app: None });
}

/// While live on Linux: the person says which application is the game,
/// because its sound was not found from the window.
#[tauri::command]
fn sound_app(app: AppHandle, name: String) {
    send(&app, Input::SoundApp(name));
}

#[tauri::command]
fn stop(app: AppHandle) {
    send(&app, Input::Stop);
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let register = args.iter().any(|arg| arg == "--register");
    // Set SMASHCLIPS_COMPANION_TRACE to see each status on stderr.
    let trace = std::env::var_os("SMASHCLIPS_COMPANION_TRACE").is_some();

    let app = tauri::Builder::default()
        // First, so a second copy hands over its link before doing anything.
        .plugin(tauri_plugin_single_instance::init(|app, args, _dir| {
            for link in links_in(&args) {
                send(app, Input::Link(link.clone()));
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .setup(move |app| {
            let handle = app.handle().clone();
            let latest = Arc::new(Mutex::new(Status::Idle));
            let seen = latest.clone();
            let machine = Machine::new(Box::new(RealSystem), Options::default(), move |status| {
                if trace {
                    // The phase only: a status can name windows and people.
                    let phase = serde_json::to_value(status).ok().and_then(|v| v["phase"].as_str().map(str::to_string));
                    eprintln!("status: {}", phase.unwrap_or_default());
                }
                *seen.lock().unwrap() = status.clone();
                let _ = handle.emit("status", status);
            });
            let feed = spawn(machine, Duration::from_secs(2));
            for link in links_in(&args) {
                feed.send(Input::Link(link.clone()));
            }
            app.manage(Companion { feed: Mutex::new(Some(feed)), status: latest });

            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    send(&handle, Input::Link(url.to_string()));
                }
            });
            if register {
                app.deep_link().register_all()?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![status, open_link, confirm_site, refresh, pick, sound_app, stop])
        .build(tauri::generate_context!())
        .expect("the companion could not start");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            // Closing the window stops the feed and gives OBS back.
            let feed = app.state::<Companion>().feed.lock().unwrap().take();
            if let Some(feed) = feed {
                feed.finish();
            }
        }
    });
}
