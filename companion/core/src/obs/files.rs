//! The OBS profile and scene collection the companion owns.
//!
//! Both are called "Smash Clips" and live next to the person's own, which
//! are never opened or changed. They are written fresh before OBS starts.
//!
//! - A profile is a folder under `basic/profiles` holding `basic.ini`
//!   (its name is `[General] Name`, see `OBSBasic::RefreshProfileCache`),
//!   `service.json` (`OBSBasic::LoadService`) and `streamEncoder.json`
//!   (`AdvancedOutput.cpp`).
//! - A scene collection is one `.json` file under `basic/scenes`; its name
//!   is the `name` inside (`OBSBasic::RefreshSceneCollectionCache`).

use super::ini;
use super::install::ObsDirs;
use crate::secret::Secret;
use crate::site::CompanionFeed;
use crate::OBS_NAME;
use serde_json::json;
use std::fs;
use std::io;
use std::path::PathBuf;

/// The folder and file name. OBS shows the name inside, not this.
pub const FILE_NAME: &str = "SmashClips";
/// The one scene in the collection.
pub const SCENE_NAME: &str = "Game";

/// The picture the feed is sent as. A window of any size is scaled to fit.
pub const WIDTH: u32 = 1920;
pub const HEIGHT: u32 = 1080;

/// What the profile needs from the site's answer.
#[derive(Clone, Debug)]
pub struct StreamSettings {
    pub whip_url: String,
    pub stream_key: Secret,
    pub video_kbps: u32,
    /// Frames per second as a fraction, e.g. 60/1.
    pub fps: (u32, u32),
}

impl StreamSettings {
    pub fn from_feed(feed: &CompanionFeed) -> Self {
        let whole = feed.fps.round();
        let fps = if (feed.fps - whole).abs() < 0.001 { (whole as u32, 1) } else { ((feed.fps * 1000.0).round() as u32, 1000) };
        StreamSettings {
            whip_url: feed.whip_url.clone(),
            stream_key: feed.stream_key.clone(),
            video_kbps: feed.video_bitrate_kbps.round() as u32,
            fps,
        }
    }
}

/// `basic.ini`: advanced output mode, so the encoder's settings come from
/// `streamEncoder.json`; x264 for video and Opus for audio.
///
/// Key names are the ones OBS reads in `AdvancedOutput.cpp` and
/// `OBSBasic.cpp` (`InitBasicConfigDefaults`, `ResetVideo`, `ResetAudio`).
/// `ffmpeg_opus` is the only audio codec the WHIP service accepts
/// (`plugins/obs-webrtc/whip-service.cpp`: audio "opus"; video "h264",
/// "hevc", "av1").
pub fn basic_ini(settings: &StreamSettings) -> String {
    let (fps_num, fps_den) = settings.fps;
    format!(
        "[General]\n\
         Name={OBS_NAME}\n\
         \n\
         [Output]\n\
         Mode=Advanced\n\
         \n\
         [AdvOut]\n\
         Encoder=obs_x264\n\
         AudioEncoder=ffmpeg_opus\n\
         TrackIndex=1\n\
         Track1Bitrate=160\n\
         ApplyServiceSettings=true\n\
         \n\
         [Video]\n\
         BaseCX={WIDTH}\n\
         BaseCY={HEIGHT}\n\
         OutputCX={WIDTH}\n\
         OutputCY={HEIGHT}\n\
         FPSType=2\n\
         FPSNum={fps_num}\n\
         FPSDen={fps_den}\n\
         \n\
         [Audio]\n\
         SampleRate=48000\n\
         ChannelSetup=Stereo\n"
    )
}

/// `service.json`: the WHIP service. Its id is `whip_custom` and its two
/// settings are `server` and `bearer_token` (`whip-service.cpp`). OBS sends
/// the token as `Authorization: Bearer …` with the SDP offer
/// (`whip-output.cpp`).
pub fn service_json(settings: &StreamSettings) -> String {
    let value = json!({
        "type": "whip_custom",
        "settings": { "server": settings.whip_url, "bearer_token": settings.stream_key.expose() },
    });
    serde_json::to_string_pretty(&value).expect("plain JSON")
}

/// `streamEncoder.json`: settings for the x264 encoder (`obs-x264.c`).
///
/// - Constant bitrate at what the site asked for.
/// - A keyframe every second. OBS's WHIP output answers lost packets but
///   not requests for a keyframe (`whip-output.cpp` has a NACK responder and
///   no PLI handler), so a viewer who joins waits for the next one.
/// - No B-frames: WebRTC players do not handle them. The WHIP service sets
///   `bf=0` and `repeat_headers` itself too (`ApplyEncoderSettings`).
/// - `zerolatency` so frames leave as they are made.
pub fn stream_encoder_json(settings: &StreamSettings) -> String {
    let value = json!({
        "rate_control": "CBR",
        "bitrate": settings.video_kbps,
        "keyint_sec": 1,
        "preset": "veryfast",
        "profile": "high",
        "tune": "zerolatency",
        "bf": 0,
    });
    serde_json::to_string_pretty(&value).expect("plain JSON")
}

/// The scene collection: one empty scene, and no "Desktop Audio" or
/// "Mic/Aux". OBS adds those to collections it makes itself, and the desktop
/// one is whole-system sound, which would send the room's voices back into
/// the room. A collection file without `DesktopAudioDevice1` and friends
/// loads with none (`OBSBasic::LoadData`).
pub fn scene_collection_json() -> String {
    let value = json!({
        "name": OBS_NAME,
        "current_scene": SCENE_NAME,
        "current_program_scene": SCENE_NAME,
        "scene_order": [{ "name": SCENE_NAME }],
        "sources": [{
            "id": "scene",
            "versioned_id": "scene",
            "name": SCENE_NAME,
            "settings": { "items": [], "id_counter": 0, "custom_size": false },
        }],
    });
    serde_json::to_string_pretty(&value).expect("plain JSON")
}

pub fn profile_dir(dirs: &ObsDirs) -> PathBuf {
    dirs.profiles.join(FILE_NAME)
}

pub fn scene_collection_file(dirs: &ObsDirs) -> PathBuf {
    dirs.scenes.join(format!("{FILE_NAME}.json"))
}

/// Writes the profile and the scene collection. Only call this while OBS is
/// not running: OBS writes its settings back when it closes.
pub fn write_obs_files(dirs: &ObsDirs, settings: &StreamSettings) -> io::Result<()> {
    let profile = profile_dir(dirs);
    fs::create_dir_all(&profile)?;
    fs::write(profile.join("basic.ini"), basic_ini(settings))?;
    write_private(profile.join("service.json"), &service_json(settings))?;
    fs::write(profile.join("streamEncoder.json"), stream_encoder_json(settings))?;
    fs::create_dir_all(&dirs.scenes)?;
    let collection = scene_collection_file(dirs);
    fs::write(&collection, scene_collection_json())?;
    // OBS keeps a `.bak` beside each collection and falls back to it.
    let _ = fs::remove_file(collection.with_extension("json.bak"));
    Ok(())
}

/// The stream key is in this file, so on Linux and macOS only the person
/// may read it.
fn write_private(path: PathBuf, text: &str) -> io::Result<()> {
    fs::write(&path, text)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

/// The profile and scene collection the person had selected, so they can be
/// selected again when the feed is over. OBS remembers them as `[Basic]
/// Profile` and `SceneCollection` (`OBSBasic::InitBasicConfig`).
pub fn selected_before(dirs: &ObsDirs) -> Selection {
    let text = fs::read_to_string(&dirs.user_ini).unwrap_or_default();
    let ours = |name: &String| name == OBS_NAME || name.is_empty();
    Selection {
        profile: ini::get(&text, "Basic", "Profile").filter(|name| !ours(name)),
        scene_collection: ini::get(&text, "Basic", "SceneCollection").filter(|name| !ours(name)),
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Selection {
    pub profile: Option<String>,
    pub scene_collection: Option<String>,
}

/// Keeps OBS's first-run wizard from opening on a machine where OBS has
/// never been started. OBS opens it when `[General] FirstRun` is not set in
/// the user settings and `global.ini` has no `[General] LastVersion`
/// (`OBSBasic::OBSInit`). Where OBS has run before, nothing is written.
pub fn skip_first_run_wizard(dirs: &ObsDirs) -> io::Result<()> {
    let global = fs::read_to_string(&dirs.global_ini).unwrap_or_default();
    let user = fs::read_to_string(&dirs.user_ini).unwrap_or_default();
    let has_run = ini::get(&global, "General", "LastVersion").is_some() || ini::get_bool(&user, "General", "FirstRun") == Some(true);
    if has_run {
        return Ok(());
    }
    if let Some(dir) = dirs.user_ini.parent() {
        fs::create_dir_all(dir)?;
    }
    fs::write(&dirs.user_ini, ini::set(&user, "General", "FirstRun", "true"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::obs::install::obs_dirs;
    use crate::obs::Version;
    use crate::testkit::temp_dir;

    fn settings() -> StreamSettings {
        StreamSettings { whip_url: "https://live.example.com/w".into(), stream_key: Secret::new("key-0123456789abcdef"), video_kbps: 8000, fps: (60, 1) }
    }

    #[test]
    fn the_profile_points_whip_at_the_room() {
        let service: serde_json::Value = serde_json::from_str(&service_json(&settings())).unwrap();
        assert_eq!(service["type"], "whip_custom");
        assert_eq!(service["settings"]["server"], "https://live.example.com/w");
        assert_eq!(service["settings"]["bearer_token"], "key-0123456789abcdef");
    }

    #[test]
    fn the_encoder_is_set_up_for_webrtc() {
        let encoder: serde_json::Value = serde_json::from_str(&stream_encoder_json(&settings())).unwrap();
        assert_eq!(encoder["bitrate"], 8000);
        assert_eq!(encoder["rate_control"], "CBR");
        assert_eq!(encoder["bf"], 0);
        assert_eq!(encoder["keyint_sec"], 1);

        let basic = basic_ini(&settings());
        assert_eq!(ini::get(&basic, "General", "Name").as_deref(), Some("Smash Clips"));
        assert_eq!(ini::get(&basic, "Output", "Mode").as_deref(), Some("Advanced"));
        assert_eq!(ini::get(&basic, "AdvOut", "Encoder").as_deref(), Some("obs_x264"));
        assert_eq!(ini::get(&basic, "AdvOut", "AudioEncoder").as_deref(), Some("ffmpeg_opus"));
        assert_eq!(ini::get(&basic, "Video", "FPSNum").as_deref(), Some("60"));
        assert_eq!(ini::get(&basic, "Video", "FPSDen").as_deref(), Some("1"));
        assert_eq!(ini::get(&basic, "Audio", "SampleRate").as_deref(), Some("48000"));
    }

    #[test]
    fn frame_rates_that_are_not_whole_become_fractions() {
        let feed: CompanionFeed = serde_json::from_value(json!({
            "label": "x", "ownerName": "y", "whipUrl": "https://a/w", "streamKey": "k", "feedToken": "t",
            "videoBitrateKbps": 6000.4, "fps": 59.94,
        }))
        .unwrap();
        let settings = StreamSettings::from_feed(&feed);
        assert_eq!(settings.fps, (59940, 1000));
        assert_eq!(settings.video_kbps, 6000);
    }

    #[test]
    fn the_scene_collection_has_one_scene_and_no_system_audio() {
        let text = scene_collection_json();
        let collection: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(collection["name"], "Smash Clips");
        assert_eq!(collection["sources"].as_array().unwrap().len(), 1);
        assert_eq!(collection["sources"][0]["id"], "scene");
        assert!(!text.contains("DesktopAudioDevice"));
        assert!(!text.contains("AuxAudioDevice"));
    }

    #[test]
    fn writes_only_its_own_files() {
        let config = temp_dir("obs-files").join("obs-studio");
        let dirs = obs_dirs(&config, Some(Version::new(33, 0, 3)));
        // The person's own profile and collection.
        fs::create_dir_all(dirs.profiles.join("Mine")).unwrap();
        fs::write(dirs.profiles.join("Mine").join("basic.ini"), "[General]\nName=Mine\n").unwrap();
        fs::create_dir_all(&dirs.scenes).unwrap();
        fs::write(dirs.scenes.join("Mine.json"), "{\"name\":\"Mine\"}").unwrap();

        write_obs_files(&dirs, &settings()).unwrap();
        write_obs_files(&dirs, &settings()).unwrap();

        assert_eq!(fs::read_to_string(dirs.profiles.join("Mine").join("basic.ini")).unwrap(), "[General]\nName=Mine\n");
        assert_eq!(fs::read_to_string(dirs.scenes.join("Mine.json")).unwrap(), "{\"name\":\"Mine\"}");
        let mut profiles: Vec<_> = fs::read_dir(&dirs.profiles).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        profiles.sort();
        assert_eq!(profiles, ["Mine", "SmashClips"]);
        let mut ours: Vec<_> = fs::read_dir(profile_dir(&dirs)).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        ours.sort();
        assert_eq!(ours, ["basic.ini", "service.json", "streamEncoder.json"]);
        assert!(scene_collection_file(&dirs).is_file());
    }

    #[cfg(unix)]
    #[test]
    fn the_file_with_the_stream_key_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let config = temp_dir("obs-private").join("obs-studio");
        let dirs = obs_dirs(&config, Some(Version::new(33, 0, 3)));
        write_obs_files(&dirs, &settings()).unwrap();
        let mode = fs::metadata(profile_dir(&dirs).join("service.json")).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[test]
    fn remembers_what_was_selected_before() {
        let config = temp_dir("obs-selected").join("obs-studio");
        fs::create_dir_all(&config).unwrap();
        let dirs = obs_dirs(&config, Some(Version::new(33, 0, 3)));
        assert_eq!(selected_before(&dirs), Selection::default());
        fs::write(&dirs.user_ini, "[Basic]\nProfile=My Stream\nSceneCollection=Friday\n").unwrap();
        assert_eq!(selected_before(&dirs), Selection { profile: Some("My Stream".into()), scene_collection: Some("Friday".into()) });
        // Left on ours by an earlier run: there is nothing to go back to.
        fs::write(&dirs.user_ini, "[Basic]\nProfile=Smash Clips\nSceneCollection=Smash Clips\n").unwrap();
        assert_eq!(selected_before(&dirs), Selection::default());
    }

    #[test]
    fn skips_the_wizard_only_where_obs_has_never_run() {
        let config = temp_dir("obs-first-run").join("obs-studio");
        let dirs = obs_dirs(&config, Some(Version::new(33, 0, 3)));
        skip_first_run_wizard(&dirs).unwrap();
        assert_eq!(fs::read_to_string(&dirs.user_ini).unwrap(), "[General]\nFirstRun=true\n");

        // OBS has run before: its files are left exactly as they are.
        let used = temp_dir("obs-used").join("obs-studio");
        fs::create_dir_all(&used).unwrap();
        let dirs = obs_dirs(&used, Some(Version::new(33, 0, 3)));
        fs::write(&dirs.global_ini, "[General]\nLastVersion=553648131\n").unwrap();
        skip_first_run_wizard(&dirs).unwrap();
        assert!(!dirs.user_ini.exists());

        // OBS 30 keeps the flag in global.ini.
        let old = temp_dir("obs-old").join("obs-studio");
        let dirs = obs_dirs(&old, Some(Version::new(30, 1, 0)));
        skip_first_run_wizard(&dirs).unwrap();
        assert_eq!(fs::read_to_string(&dirs.global_ini).unwrap(), "[General]\nFirstRun=true\n");
    }
}
