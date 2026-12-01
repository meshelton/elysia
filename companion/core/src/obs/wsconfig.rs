//! OBS's built-in WebSocket server: is it on, and on which port and password.
//!
//! The server is off by default (`Config.h` in obs-websocket: `ServerEnabled
//! = false`, port 4455, `AuthRequired = true`). The launch parameters
//! `--websocket_port` and `--websocket_password` only override the port and
//! password; they do not switch the server on (`Config::Load`). So it has to
//! be enabled in OBS's settings file before OBS starts.
//!
//! Where the settings live changed with obs-websocket 5.5 (commit "Config:
//! Migrate config/persistent data to plugin_config directory"):
//!
//! - OBS 30.2 and newer: `plugin_config/obs-websocket/config.json` with
//!   `first_load`, `server_enabled`, `server_port`, `alerts_enabled`,
//!   `auth_required`, `server_password`. (OBS 30.2.3 ships obs-websocket
//!   5.5.2, which has the change; OBS 30.1.2 ships one from before it.)
//! - OBS 30.0 and 30.1: `global.ini`, section `[OBSWebSocket]`, keys
//!   `FirstLoad`, `ServerEnabled`, `ServerPort`, `AlertsEnabled`,
//!   `AuthRequired`, `ServerPassword`.
//!
//! If the person already uses the WebSocket server, their port and password
//! are kept: the only thing ever changed is switching the server on, and
//! giving it a password if it has none yet.

use super::install::ObsDirs;
use super::{ini, Version};
use base64::Engine;
use serde_json::{json, Value};
use std::fs;
use std::io;

pub const DEFAULT_PORT: u16 = 4455;

/// The first OBS whose obs-websocket reads `config.json`.
const JSON_SINCE: Version = Version::new(30, 2, 0);

#[derive(Clone, PartialEq, Eq)]
pub struct WsSettings {
    pub enabled: bool,
    pub port: u16,
    /// `None` when the server takes connections without a password.
    pub password: Option<String>,
}

impl std::fmt::Debug for WsSettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let password = if self.password.is_some() { "set" } else { "none" };
        write!(f, "WsSettings {{ enabled: {}, port: {}, password: {password} }}", self.enabled, self.port)
    }
}

fn uses_json(version: Option<Version>) -> bool {
    version.is_none_or(|v| v >= JSON_SINCE)
}

fn json_file(dirs: &ObsDirs) -> std::path::PathBuf {
    dirs.config.join("plugin_config").join("obs-websocket").join("config.json")
}

/// A password of our own for a server that has none: 24 random characters.
fn new_password() -> io::Result<String> {
    let mut bytes = [0u8; 18];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

/// The settings as they are on disk now, or `None` if OBS has never written
/// any (a fresh install, or the server never looked at).
pub fn read(dirs: &ObsDirs, version: Option<Version>) -> Option<WsSettings> {
    if uses_json(version) {
        let config: Value = serde_json::from_str(&fs::read_to_string(json_file(dirs)).ok()?).ok()?;
        let auth = config["auth_required"].as_bool().unwrap_or(true);
        let password = config["server_password"].as_str().unwrap_or_default().to_string();
        Some(WsSettings {
            enabled: config["server_enabled"].as_bool().unwrap_or(false),
            port: config["server_port"].as_u64().and_then(|p| u16::try_from(p).ok()).unwrap_or(DEFAULT_PORT),
            password: (auth && !password.is_empty()).then_some(password),
        })
    } else {
        let text = fs::read_to_string(&dirs.global_ini).ok()?;
        ini::get(&text, "OBSWebSocket", "ServerEnabled")?;
        let auth = ini::get_bool(&text, "OBSWebSocket", "AuthRequired").unwrap_or(true);
        let password = ini::get(&text, "OBSWebSocket", "ServerPassword").unwrap_or_default();
        Some(WsSettings {
            enabled: ini::get_bool(&text, "OBSWebSocket", "ServerEnabled").unwrap_or(false),
            port: ini::get(&text, "OBSWebSocket", "ServerPort").and_then(|p| p.parse().ok()).unwrap_or(DEFAULT_PORT),
            password: (auth && !password.is_empty()).then_some(password),
        })
    }
}

/// Makes sure the server will be on the next time OBS starts, and answers
/// how to connect to it. Only call this while OBS is not running: OBS writes
/// these settings back when it closes.
pub fn ensure_enabled(dirs: &ObsDirs, version: Option<Version>) -> io::Result<WsSettings> {
    if uses_json(version) {
        ensure_json(dirs)
    } else {
        ensure_ini(dirs)
    }
}

fn ensure_json(dirs: &ObsDirs) -> io::Result<WsSettings> {
    let file = json_file(dirs);
    let mut config: Value = fs::read_to_string(&file).ok().and_then(|text| serde_json::from_str(&text).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}));
    let before = config.clone();

    let auth = config["auth_required"].as_bool().unwrap_or(true);
    let has_password = config["server_password"].as_str().is_some_and(|p| !p.is_empty());
    if auth && !has_password {
        config["server_password"] = json!(new_password()?);
        config["auth_required"] = json!(true);
    }
    // With `first_load` still set, obs-websocket would write its own
    // settings on start; say that the first load has happened.
    config["first_load"] = json!(false);
    config["server_enabled"] = json!(true);
    if !config["server_port"].is_u64() {
        config["server_port"] = json!(DEFAULT_PORT);
    }
    if config.get("alerts_enabled").is_none() {
        config["alerts_enabled"] = json!(false);
    }

    if config != before {
        if let Some(dir) = file.parent() {
            fs::create_dir_all(dir)?;
        }
        fs::write(&file, serde_json::to_string_pretty(&config).map_err(io::Error::other)?)?;
    }
    read(dirs, None).ok_or_else(|| io::Error::other("the WebSocket settings could not be read back"))
}

fn ensure_ini(dirs: &ObsDirs) -> io::Result<WsSettings> {
    const SECTION: &str = "OBSWebSocket";
    let before = fs::read_to_string(&dirs.global_ini).unwrap_or_default();
    let mut text = before.clone();

    let auth = ini::get_bool(&text, SECTION, "AuthRequired").unwrap_or(true);
    let has_password = ini::get(&text, SECTION, "ServerPassword").is_some_and(|p| !p.is_empty());
    if auth && !has_password {
        text = ini::set(&text, SECTION, "ServerPassword", &new_password()?);
        text = ini::set(&text, SECTION, "AuthRequired", "true");
    }
    if ini::get_bool(&text, SECTION, "FirstLoad") != Some(false) {
        text = ini::set(&text, SECTION, "FirstLoad", "false");
    }
    if ini::get_bool(&text, SECTION, "ServerEnabled") != Some(true) {
        text = ini::set(&text, SECTION, "ServerEnabled", "true");
    }
    if ini::get(&text, SECTION, "ServerPort").is_none() {
        text = ini::set(&text, SECTION, "ServerPort", &DEFAULT_PORT.to_string());
    }

    if text != before {
        if let Some(dir) = dirs.global_ini.parent() {
            fs::create_dir_all(dir)?;
        }
        fs::write(&dirs.global_ini, text)?;
    }
    read(dirs, Some(Version::new(30, 0, 0))).ok_or_else(|| io::Error::other("the WebSocket settings could not be read back"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::obs::install::obs_dirs;
    use crate::testkit::temp_dir;

    const NEW: Option<Version> = Some(Version::new(33, 0, 3));
    const OLD: Option<Version> = Some(Version::new(30, 1, 2));

    fn fresh(name: &str, version: Option<Version>) -> ObsDirs {
        obs_dirs(&temp_dir(name).join("obs-studio"), version)
    }

    #[test]
    fn a_fresh_install_gets_the_server_switched_on_with_a_password() {
        let dirs = fresh("ws-fresh", NEW);
        assert_eq!(read(&dirs, NEW), None);
        let settings = ensure_enabled(&dirs, NEW).unwrap();
        assert!(settings.enabled);
        assert_eq!(settings.port, 4455);
        assert_eq!(settings.password.as_ref().unwrap().len(), 24);

        let written: Value = serde_json::from_str(&fs::read_to_string(json_file(&dirs)).unwrap()).unwrap();
        assert_eq!(written["first_load"], false);
        assert_eq!(written["server_enabled"], true);
        assert_eq!(written["auth_required"], true);

        // A second run changes nothing: same password.
        assert_eq!(ensure_enabled(&dirs, NEW).unwrap(), settings);
    }

    #[test]
    fn the_persons_own_port_and_password_are_kept() {
        let dirs = fresh("ws-kept", NEW);
        fs::create_dir_all(json_file(&dirs).parent().unwrap()).unwrap();
        let theirs = r#"{"alerts_enabled":true,"auth_required":true,"first_load":false,"server_enabled":true,"server_password":"their own","server_port":4460}"#;
        fs::write(json_file(&dirs), theirs).unwrap();
        let settings = ensure_enabled(&dirs, NEW).unwrap();
        assert_eq!(settings, WsSettings { enabled: true, port: 4460, password: Some("their own".into()) });
        // Nothing needed changing, so the file was not rewritten at all.
        assert_eq!(fs::read_to_string(json_file(&dirs)).unwrap(), theirs);
    }

    #[test]
    fn a_server_that_is_off_is_switched_on_and_nothing_else_changes() {
        let dirs = fresh("ws-off", NEW);
        fs::create_dir_all(json_file(&dirs).parent().unwrap()).unwrap();
        fs::write(json_file(&dirs), r#"{"alerts_enabled":true,"auth_required":true,"first_load":false,"server_enabled":false,"server_password":"abc123","server_port":4999}"#).unwrap();
        assert_eq!(read(&dirs, NEW).unwrap().enabled, false);
        let settings = ensure_enabled(&dirs, NEW).unwrap();
        assert_eq!(settings, WsSettings { enabled: true, port: 4999, password: Some("abc123".into()) });
        let written: Value = serde_json::from_str(&fs::read_to_string(json_file(&dirs)).unwrap()).unwrap();
        assert_eq!(written["alerts_enabled"], true);
    }

    #[test]
    fn a_server_without_a_password_is_respected() {
        let dirs = fresh("ws-open", NEW);
        fs::create_dir_all(json_file(&dirs).parent().unwrap()).unwrap();
        fs::write(json_file(&dirs), r#"{"auth_required":false,"first_load":false,"server_enabled":true,"server_password":"","server_port":4455}"#).unwrap();
        let settings = ensure_enabled(&dirs, NEW).unwrap();
        assert_eq!(settings.password, None);
    }

    #[test]
    fn obs_30_0_and_30_1_keep_it_in_global_ini() {
        let dirs = fresh("ws-old", OLD);
        fs::create_dir_all(&dirs.config).unwrap();
        fs::write(&dirs.global_ini, "[General]\nLastVersion=503316482\n\n[Basic]\nProfile=Mine\n").unwrap();
        assert_eq!(read(&dirs, OLD), None);
        let settings = ensure_enabled(&dirs, OLD).unwrap();
        assert!(settings.enabled);
        assert_eq!(settings.port, 4455);
        assert!(settings.password.is_some());
        let text = fs::read_to_string(&dirs.global_ini).unwrap();
        assert!(text.starts_with("[General]\nLastVersion=503316482\n\n[Basic]\nProfile=Mine\n"));
        assert_eq!(ini::get(&text, "OBSWebSocket", "ServerEnabled").as_deref(), Some("true"));
        assert_eq!(ini::get(&text, "OBSWebSocket", "FirstLoad").as_deref(), Some("false"));
        assert!(!json_file(&dirs).exists());
        assert_eq!(ensure_enabled(&dirs, OLD).unwrap(), settings);
    }

    #[test]
    fn obs_30_keeps_an_existing_port_and_password() {
        let dirs = fresh("ws-old-kept", OLD);
        fs::create_dir_all(&dirs.config).unwrap();
        fs::write(&dirs.global_ini, "[OBSWebSocket]\nFirstLoad=false\nServerEnabled=false\nServerPort=4470\nAlertsEnabled=false\nAuthRequired=true\nServerPassword=mine\n").unwrap();
        let settings = ensure_enabled(&dirs, OLD).unwrap();
        assert_eq!(settings, WsSettings { enabled: true, port: 4470, password: Some("mine".into()) });
    }

    #[test]
    fn the_password_stays_out_of_debug_output() {
        let settings = WsSettings { enabled: true, port: 4455, password: Some("hunter2".into()) };
        assert!(!format!("{settings:?}").contains("hunter2"));
    }
}
