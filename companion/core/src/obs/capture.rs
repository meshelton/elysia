//! How to capture one game's picture and sound on each system.
//!
//! The capture is created over the WebSocket after OBS has started, with
//! input kinds chosen from what that OBS says it has (`GetInputKindList`),
//! so no source JSON is written by hand per platform.
//!
//! Sound is that application's only, where OBS can do it. Whole-system
//! sound is never used: it contains the room's voices and would echo.
//!
//! | System | Picture | Sound |
//! | --- | --- | --- |
//! | Windows | `window_capture` (Windows Graphics Capture) | `wasapi_process_output_capture` |
//! | macOS 13+ | `screen_capture`, window mode | the same input |
//! | macOS 12 | `screen_capture`, window mode | none |
//! | Linux, X11 | `xcomposite_input` | see below |
//! | Linux, Wayland only | `pipewire-window-capture-source` | see below |
//!
//! OBS 33 on Linux has no input of its own for one application's sound, so
//! there are two ways, picked from what OBS has:
//!
//! - `pipewire_audio_application_capture`, when the third-party plugin
//!   obs-pipewire-audio-capture is installed: it records one application.
//! - Otherwise `pulse_output_capture`, pointed at the monitor of a sink
//!   that the companion makes and puts only the game on (`crate::sound`).
//!   Its default device is the default sink's monitor, which is whole-system
//!   sound, so the input is never created without a device.
//!
//! A warning for whoever changes this. `GetInputPropertiesListPropertyItems`
//! crashes OBS when a list holds an item whose value is a null string
//! (obs-websocket 5.7.6 builds a JSON string from the null pointer; seen
//! with OBS 33.0.3 on Linux, where it took OBS down). Two lists have such an
//! item:
//!
//! - `xcomposite_input`'s `capture_window`, while no window is set ("Select
//!   a window" has a null value). So the input is created with a
//!   placeholder window, which makes OBS list that instead.
//! - macOS `screen_capture`'s `application` and `display_uuid` lists, always
//!   (`mac-sck-common.m` adds `" "` with a null value). So macOS uses window
//!   mode, whose list holds numbers, and never asks for those two.

use crate::system::Os;
use serde::Serialize;
use serde_json::{json, Value};

/// The names of the inputs the companion creates in its scene.
pub const VIDEO_INPUT: &str = "Smash Clips game";
pub const AUDIO_INPUT: &str = "Smash Clips game audio";

/// The window `xcomposite_input` is given before the person picks one: an
/// id that no window has, in OBS's `id\r\nname\r\nclass` form. See the
/// warning at the top of this file for why it cannot simply be empty.
pub const NO_WINDOW_YET: &str = "0\r\nNothing yet\r\nsmashclips-placeholder";

/// Something that can be captured: a window, or on macOS an application.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Target {
    /// What to show the person.
    pub label: String,
    /// What OBS wants back, exactly as it listed it.
    pub value: Value,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Audio {
    /// A second input that captures one application's sound (Windows).
    Separate { kind: String },
    /// The video input carries the application's sound itself (macOS 13+).
    WithVideo,
    /// A second input that records a sound device which the companion fills
    /// with the game's sound only (Linux; see `crate::sound`).
    GameSink { kind: String },
    /// A second input from the obs-pipewire-audio-capture plugin, which
    /// records one application by name (Linux).
    PipewireApp { kind: String },
    /// This OBS cannot capture one application's sound.
    Unavailable { why: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Picker {
    /// OBS lists what can be captured in this property of the video input.
    List { property: String },
    /// The desktop shows its own "share a window" dialog (Wayland portal).
    SystemDialog,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CapturePlan {
    os: Os,
    pub video_kind: String,
    pub picker: Picker,
    pub audio: Audio,
    /// Linux under X11: OBS's screen capture, for when its window capture
    /// has no picture (see `crate::obs::picture`). `None` elsewhere.
    pub screen_kind: Option<String>,
}

/// The input kind with this id in OBS's list. Kinds are listed with a
/// version suffix when they have one (`xshm_input_v2`), and `CreateInput`
/// wants the listed spelling.
fn find_kind(kinds: &[String], id: &str) -> Option<String> {
    kinds.iter().find(|kind| kind.as_str() == id).or_else(|| kinds.iter().find(|kind| kind.strip_prefix(id).is_some_and(|rest| rest.starts_with("_v")))).cloned()
}

/// Chooses how to capture from the input kinds this OBS has.
/// `macos_major` is the macOS version (13 for Ventura), when known.
pub fn plan(os: Os, kinds: &[String], macos_major: Option<u32>) -> Result<CapturePlan, String> {
    match os {
        Os::Windows => {
            // `window_capture` settings are in `plugins/win-capture/window-capture.c`.
            let video_kind = find_kind(kinds, "window_capture").ok_or("This OBS has no window capture.")?;
            // Registered on Windows 10 2004 and newer (`win-wasapi/plugin-main.cpp`).
            let audio = match find_kind(kinds, "wasapi_process_output_capture") {
                Some(kind) => Audio::Separate { kind },
                None => Audio::Unavailable { why: "This Windows is too old for OBS to capture one application's sound (it needs Windows 10 version 2004 or newer).".into() },
            };
            Ok(CapturePlan { os, video_kind, picker: Picker::List { property: "window".into() }, audio, screen_kind: None })
        }
        Os::MacOs => {
            // ScreenCaptureKit, `plugins/mac-capture/mac-sck-video-capture.m`,
            // in window mode (see the warning at the top for why not
            // application mode). From macOS 13 the capture carries sound
            // (`setCapturesAudio:YES`); with a one-window filter that is the
            // sound of the application the window belongs to. Before 13
            // there is a picture and no sound.
            let video_kind = find_kind(kinds, "screen_capture").ok_or("This OBS has no macOS screen capture (it needs macOS 12.5 or newer).")?;
            let audio = if macos_major.is_some_and(|major| major >= 13) {
                Audio::WithVideo
            } else {
                Audio::Unavailable { why: "OBS can capture an application's sound from macOS 13.".into() }
            };
            Ok(CapturePlan { os, video_kind, picker: Picker::List { property: "window".into() }, audio, screen_kind: None })
        }
        Os::Linux => {
            // OBS 33 has no built-in way to capture one application's sound
            // on Linux: its only audio inputs are PulseAudio, ALSA, JACK and
            // friends, which take devices. The plugin that does it is
            // third-party (`src/pipewire-audio-capture-app.c` in
            // github.com/dimtpap/obs-pipewire-audio-capture registers
            // `pipewire_audio_application_capture`). Without it, OBS's own
            // PulseAudio input (`plugins/linux-pulseaudio/pulse-input.c`)
            // records a device the companion makes for the game.
            let audio = if let Some(kind) = find_kind(kinds, "pipewire_audio_application_capture") {
                Audio::PipewireApp { kind }
            } else if let Some(kind) = find_kind(kinds, "pulse_output_capture") {
                Audio::GameSink { kind }
            } else {
                Audio::Unavailable { why: "This OBS was built without PulseAudio, so it cannot record the game's sound and the feed has picture only.".into() }
            };
            if let Some(video_kind) = find_kind(kinds, "xcomposite_input") {
                // `plugins/linux-capture/xcomposite-input.c`.
                // `plugins/linux-capture/xshm-input.c`, listed as `xshm_input_v2`.
                let screen_kind = find_kind(kinds, "xshm_input");
                return Ok(CapturePlan { os, video_kind, picker: Picker::List { property: "capture_window".into() }, audio, screen_kind });
            }
            // Qt on Wayland: only the portal captures exist
            // (`plugins/linux-pipewire/screencast-portal.c`).
            let video_kind = find_kind(kinds, "pipewire-window-capture-source")
                .or_else(|| find_kind(kinds, "pipewire-screen-capture-source"))
                .ok_or("This OBS has no window capture.")?;
            Ok(CapturePlan { os, video_kind, picker: Picker::SystemDialog, audio, screen_kind: None })
        }
    }
}

impl CapturePlan {
    /// Settings for the video input before anything is picked. It must not
    /// capture anything yet: on macOS the default would be a whole display.
    pub fn idle_settings(&self) -> Value {
        match (self.os, &self.picker) {
            // `type`: 0 display, 1 window, 2 application (`mac-sck-common.h`).
            (Os::MacOs, _) => json!({ "type": 1 }),
            (Os::Linux, Picker::List { .. }) => json!({ "capture_window": NO_WINDOW_YET }),
            _ => json!({}),
        }
    }

    /// Settings that point the video input at the picked target.
    pub fn video_settings(&self, target: &Value) -> Value {
        match (self.os, &self.picker) {
            // `method` 2 is Windows Graphics Capture (the `METHOD_WGC` enum),
            // which sees games drawn by the graphics card; the automatic
            // choice falls back to a method that shows them black.
            // `priority` 2 matches the window again by its program
            // (`WINDOW_PRIORITY_EXE`) if its title changes.
            // `capture_audio` stays off: sound has its own input, so it can
            // be left out.
            (Os::Windows, _) => json!({ "window": target, "method": 2, "priority": 2, "cursor": true, "client_area": true, "capture_audio": false }),
            (Os::MacOs, _) => json!({ "type": 1, "window": target, "show_cursor": true }),
            (Os::Linux, Picker::List { .. }) => json!({ "capture_window": target, "show_cursor": true }),
            (Os::Linux, Picker::SystemDialog) => json!({}),
        }
    }

    /// Settings for OBS's screen capture on one screen (a value from its
    /// `screen` list). Its default, -1, is "select a display" and shows
    /// nothing. The part of the screen that is sent is cut out with the
    /// scene item's crop, not with the input's own `cut_*` settings, so the
    /// same request also scales it to fill the picture.
    pub fn screen_settings(&self, screen: &Value) -> Value {
        json!({ "screen": screen, "show_cursor": true })
    }

    /// Settings for the separate audio input, for the same window.
    /// `wasapi_process_output_capture` takes the same window string as
    /// `window_capture` (`win-wasapi.cpp`: `window` and `priority`).
    pub fn audio_settings(&self, target: &Value) -> Value {
        json!({ "window": target, "priority": 2 })
    }

    /// Settings for `pulse_output_capture`: `device_id` is the name of a
    /// PulseAudio source, here a sink's monitor (`pulse-input.c` lists
    /// `monitor_source_name` for each sink). The default, `"default"`, is the
    /// default sink's monitor and must never be used.
    pub fn sink_sound_settings(&self, monitor: &str) -> Value {
        json!({ "device_id": monitor })
    }

    /// Settings for the plugin's application capture, from
    /// `pipewire-audio-capture-app.c` in obs-pipewire-audio-capture 1.2.2:
    /// `CaptureMode` 0 is one application, `TargetName` is compared without
    /// regard to case with the application's program name and its name,
    /// `MatchPriorty` (spelled so) only orders the plugin's own list, and
    /// `ExceptApp` would invert the choice into "everything but".
    pub fn app_sound_settings(&self, app: &str) -> Value {
        json!({ "CaptureMode": 0, "MatchPriorty": 0, "ExceptApp": false, "TargetName": app })
    }

    /// Whether one application's sound can be sent at all.
    pub fn audio_note(&self) -> Option<&str> {
        match &self.audio {
            Audio::Unavailable { why } => Some(why),
            _ => None,
        }
    }

    /// Turns OBS's list (`GetInputPropertiesListPropertyItems`: objects with
    /// `itemName`, `itemValue`, `itemEnabled`) into what the person picks
    /// from, without OBS itself and without us.
    pub fn targets(&self, items: &[Value]) -> Vec<Target> {
        items
            .iter()
            .filter(|item| item["itemEnabled"].as_bool() != Some(false))
            .filter_map(|item| {
                let label = item["itemName"].as_str()?.trim().to_string();
                let value = item["itemValue"].clone();
                let empty = match &value {
                    Value::String(text) => text.is_empty(),
                    Value::Number(number) => number.as_u64() == Some(0),
                    _ => true,
                };
                (!empty && !label.is_empty() && !self.is_ours(&label, &value)).then_some(Target { label, value })
            })
            .collect()
    }

    fn is_ours(&self, label: &str, value: &Value) -> bool {
        let value = value.as_str().unwrap_or_default();
        if label.contains("Smash Clips Companion") {
            return true;
        }
        match self.os {
            // `title:class:exe` (`libobs/util/windows/window-helpers.c`).
            Os::Windows => value.ends_with(":obs64.exe"),
            // Window names are `[Application] Title` (`window-utils.m`).
            Os::MacOs => label.starts_with("[OBS]") || label.starts_with("[OBS Studio]"),
            // `id\r\nname\r\nclass` (`xcomposite-input.c`).
            Os::Linux => value.ends_with("\r\nobs") || value == NO_WINDOW_YET,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn windows_captures_the_window_and_only_its_sound() {
        let plan = plan(Os::Windows, &kinds(&["image_source", "window_capture", "game_capture", "wasapi_output_capture", "wasapi_process_output_capture"]), None).unwrap();
        assert_eq!(plan.video_kind, "window_capture");
        assert_eq!(plan.picker, Picker::List { property: "window".into() });
        assert_eq!(plan.audio, Audio::Separate { kind: "wasapi_process_output_capture".into() });
        let target = json!("Factorio 2.0:SDL_app:factorio.exe");
        assert_eq!(plan.video_settings(&target)["window"], target);
        assert_eq!(plan.video_settings(&target)["method"], 2);
        assert_eq!(plan.audio_settings(&target), json!({ "window": "Factorio 2.0:SDL_app:factorio.exe", "priority": 2 }));
        assert_eq!(plan.audio_note(), None);
    }

    #[test]
    fn an_old_windows_gets_picture_only_never_system_sound() {
        let plan = plan(Os::Windows, &kinds(&["window_capture", "wasapi_output_capture"]), None).unwrap();
        assert!(matches!(plan.audio, Audio::Unavailable { .. }));
    }

    #[test]
    fn macos_13_captures_a_window_with_its_applications_sound() {
        let plan = plan(Os::MacOs, &kinds(&["screen_capture", "sck_audio_capture", "coreaudio_output_capture"]), Some(14)).unwrap();
        // Never the application list: asking OBS for it crashes OBS.
        assert_eq!(plan.picker, Picker::List { property: "window".into() });
        assert_eq!(plan.audio, Audio::WithVideo);
        // Not the default, which is a whole display.
        assert_eq!(plan.idle_settings(), json!({ "type": 1 }));
        assert_eq!(plan.video_settings(&json!(4711)), json!({ "type": 1, "window": 4711, "show_cursor": true }));
        let items = vec![
            json!({ "itemName": " ", "itemValue": 0, "itemEnabled": true }),
            json!({ "itemName": "[OBS] OBS 33.0.3 - Profile: Smash Clips", "itemValue": 12, "itemEnabled": true }),
            json!({ "itemName": "[Factorio] Factorio 2.0", "itemValue": 4711, "itemEnabled": true }),
        ];
        assert_eq!(plan.targets(&items), vec![Target { label: "[Factorio] Factorio 2.0".into(), value: json!(4711) }]);
    }

    #[test]
    fn macos_12_captures_a_window_without_sound() {
        let plan = plan(Os::MacOs, &kinds(&["screen_capture"]), Some(12)).unwrap();
        assert_eq!(plan.picker, Picker::List { property: "window".into() });
        assert!(plan.audio_note().is_some());
        // The version not being known is treated the same way.
        assert!(super::plan(Os::MacOs, &kinds(&["screen_capture"]), None).unwrap().audio_note().is_some());
    }

    #[test]
    fn linux_on_x11_lists_windows_and_records_a_sink_made_for_the_game() {
        let plan = plan(Os::Linux, &kinds(&["xshm_input_v2", "xcomposite_input", "pulse_input_capture", "pulse_output_capture", "pipewire-screen-capture-source"]), None).unwrap();
        assert_eq!(plan.video_kind, "xcomposite_input");
        assert_eq!(plan.picker, Picker::List { property: "capture_window".into() });
        assert_eq!(plan.audio, Audio::GameSink { kind: "pulse_output_capture".into() });
        assert_eq!(plan.audio_note(), None);
        // Always a named device: the default one is whole-system sound.
        assert_eq!(plan.sink_sound_settings("smashclips_game.monitor"), json!({ "device_id": "smashclips_game.monitor" }));
        // Never empty: an empty window makes OBS list an item that crashes it.
        assert_eq!(plan.idle_settings(), json!({ "capture_window": NO_WINDOW_YET }));
    }

    #[test]
    fn linux_with_the_pipewire_plugin_records_the_application_itself() {
        let plan = plan(Os::Linux, &kinds(&["xcomposite_input", "pulse_output_capture", "pipewire_audio_input_capture", "pipewire_audio_output_capture", "pipewire_audio_application_capture"]), None).unwrap();
        assert_eq!(plan.audio, Audio::PipewireApp { kind: "pipewire_audio_application_capture".into() });
        assert_eq!(plan.app_sound_settings("factorio"), json!({ "CaptureMode": 0, "MatchPriorty": 0, "ExceptApp": false, "TargetName": "factorio" }));
    }

    #[test]
    fn linux_without_pulseaudio_in_obs_has_picture_only() {
        let plan = plan(Os::Linux, &kinds(&["xcomposite_input", "alsa_input_capture"]), None).unwrap();
        assert!(plan.audio_note().unwrap().contains("picture only"));
    }

    #[test]
    fn linux_on_wayland_only_falls_back_to_the_desktops_own_dialog() {
        let plan = plan(Os::Linux, &kinds(&["pipewire-desktop-capture-source", "pipewire-window-capture-source", "pulse_output_capture"]), None).unwrap();
        assert_eq!(plan.video_kind, "pipewire-window-capture-source");
        assert_eq!(plan.picker, Picker::SystemDialog);
    }

    #[test]
    fn says_so_when_obs_cannot_capture_windows_at_all() {
        assert!(plan(Os::Linux, &kinds(&["image_source"]), None).is_err());
        assert!(plan(Os::Windows, &kinds(&["image_source"]), None).is_err());
        assert!(plan(Os::MacOs, &kinds(&["display_capture"]), Some(14)).is_err());
    }

    #[test]
    fn kinds_listed_with_a_version_are_found() {
        assert_eq!(find_kind(&kinds(&["xshm_input", "xshm_input_v2"]), "xshm_input").as_deref(), Some("xshm_input"));
        assert_eq!(find_kind(&kinds(&["window_capture_v3"]), "window_capture").as_deref(), Some("window_capture_v3"));
        assert_eq!(find_kind(&kinds(&["window_capture_extra"]), "window_capture"), None);
    }

    #[test]
    fn the_list_leaves_out_placeholders_obs_and_the_companion() {
        let plan = plan(Os::Linux, &kinds(&["xcomposite_input"]), None).unwrap();
        let items = vec![
            json!({ "itemName": "Nothing yet", "itemValue": NO_WINDOW_YET, "itemEnabled": true }),
            json!({ "itemName": "Empty", "itemValue": "", "itemEnabled": true }),
            json!({ "itemName": "Factorio", "itemValue": "4194311\r\nFactorio\r\nfactorio", "itemEnabled": true }),
            json!({ "itemName": "OBS 33.0.3 - Profile: Smash Clips", "itemValue": "8388614\r\nOBS 33.0.3\r\nobs", "itemEnabled": true }),
            json!({ "itemName": "Smash Clips Companion", "itemValue": "123\r\nSmash Clips Companion\r\ncompanion", "itemEnabled": true }),
            json!({ "itemName": "Greyed out", "itemValue": "5\r\nx\r\ny", "itemEnabled": false }),
        ];
        let targets = plan.targets(&items);
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].label, "Factorio");
        assert_eq!(targets[0].value, json!("4194311\r\nFactorio\r\nfactorio"));

        let windows = super::plan(Os::Windows, &kinds(&["window_capture"]), None).unwrap();
        let items = vec![
            json!({ "itemName": "[obs64.exe]: OBS 33.0.3", "itemValue": "OBS 33.0.3:Qt663QWindowIcon:obs64.exe", "itemEnabled": true }),
            json!({ "itemName": "[factorio.exe]: Factorio", "itemValue": "Factorio:SDL_app:factorio.exe", "itemEnabled": true }),
        ];
        assert_eq!(windows.targets(&items).len(), 1);
    }
}
