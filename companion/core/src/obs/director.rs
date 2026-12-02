//! Driving a running OBS over its WebSocket: get it ready, list what can be
//! captured, capture one thing, start the stream, watch it, stop it.
//!
//! Request and field names are from obs-websocket's
//! `docs/generated/protocol.md`.

use super::capture::{self, Audio, CapturePlan, Picker, Target, AUDIO_INPUT, VIDEO_INPUT};
use super::picture::{self, Crop, Look, Picture, Rect, LOOK_SIZE};
use super::files::{Selection, StreamSettings, SCENE_NAME};
use super::ws::{status, ObsClient, WsError};
use super::{Version, OLDEST_OBS};
use crate::system::Os;
use crate::OBS_NAME;
use serde::Serialize;
use serde_json::{json, Value};
use std::fmt;
use std::time::{Duration, Instant};

#[derive(Debug)]
pub enum ObsError {
    Ws(WsError),
    TooOld(Version),
    /// This build of OBS has no WHIP output (Ubuntu's PPA build, for one).
    NoWhip,
    /// The OBS that answered is on the person's own profile or scenes.
    NotOurs,
    /// OBS has no way to capture a window here.
    NoCapture(String),
    /// The stream was started and did not get going.
    DidNotStart(String),
}

impl From<WsError> for ObsError {
    fn from(error: WsError) -> Self {
        ObsError::Ws(error)
    }
}

impl fmt::Display for ObsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ObsError::Ws(error) => write!(f, "{error}"),
            ObsError::TooOld(version) => write!(f, "This is OBS {version}. Version {} or newer is needed.", OLDEST_OBS.major),
            ObsError::NoWhip => f.write_str("This build of OBS cannot send to the room: it has no WHIP output. On Linux, use the Flatpak build of OBS."),
            ObsError::NotOurs => f.write_str("OBS is already open with your own scenes. Close OBS and press the button on the room page again; the companion starts OBS itself and leaves your scenes alone."),
            ObsError::NoCapture(why) => f.write_str(why),
            ObsError::DidNotStart(why) => write!(f, "OBS could not start sending to the room. {why}"),
        }
    }
}

impl std::error::Error for ObsError {}

/// How the stream is doing, from `GetStreamStatus`.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    /// Sending, and not in the middle of reconnecting.
    pub connected: bool,
    pub reconnecting: bool,
    /// What actually left this machine since the last look, in kbit/s.
    pub bitrate_kbps: u32,
    /// Frames OBS had to drop because the connection could not keep up.
    pub dropped_frames: u64,
    pub total_frames: u64,
    /// How long the stream has been up.
    pub seconds: u64,
}

pub struct Director {
    client: ObsClient,
    plan: CapturePlan,
    scene_item: u64,
    /// Bytes sent at the last look, for the bitrate.
    last_bytes: Option<(Instant, u64)>,
    /// Set while the feed shows a part of the screen instead of the window
    /// itself: the screens OBS listed, and where the window was last put.
    screen_part: Option<(Vec<(Value, Rect)>, Rect)>,
}

/// How long to keep asking an OBS that is still loading.
const LOADING_PATIENCE: Duration = Duration::from_secs(60);

impl Director {
    /// Takes over an OBS that is on the companion's profile and scene
    /// collection, and leaves it with one empty capture in the scene.
    pub fn prepare(mut client: ObsClient, os: Os, macos_major: Option<u32>, settings: &StreamSettings) -> Result<Director, ObsError> {
        // The server takes connections before OBS has finished loading and
        // answers "not ready" (207) until it has.
        let deadline = Instant::now() + LOADING_PATIENCE;
        let version = loop {
            match client.call("GetVersion", Value::Null) {
                Ok(version) => break version,
                Err(error) if error.is_code(status::NOT_READY) && Instant::now() < deadline => std::thread::sleep(Duration::from_millis(250)),
                Err(error) => return Err(error.into()),
            }
        };
        if let Some(version) = version["obsVersion"].as_str().and_then(Version::find_in) {
            if version < OLDEST_OBS {
                return Err(ObsError::TooOld(version));
            }
        }

        // Never touch an OBS that is showing the person's own things.
        let profile = Self::ready_call(&mut client, "GetProfileList", deadline)?;
        let collection = Self::ready_call(&mut client, "GetSceneCollectionList", deadline)?;
        if profile["currentProfileName"] != OBS_NAME || collection["currentSceneCollectionName"] != OBS_NAME {
            return Err(ObsError::NotOurs);
        }

        // A stream left running by an earlier feed would carry the old key.
        if client.call("GetStreamStatus", Value::Null)?["outputActive"].as_bool() == Some(true) {
            Self::stop_and_wait(&mut client)?;
        }

        // Point WHIP at this feed. The profile on disk says the same; this
        // also covers an OBS that was already open from an earlier feed, and
        // it is how a build without WHIP shows itself: OBS cannot create the
        // service and answers 700.
        let service = json!({
            "streamServiceType": "whip_custom",
            "streamServiceSettings": { "server": settings.whip_url, "bearer_token": settings.stream_key.expose() },
        });
        match client.call("SetStreamServiceSettings", service) {
            Ok(_) => {}
            Err(error) if error.is_code(status::RESOURCE_CREATION_FAILED) => return Err(ObsError::NoWhip),
            Err(error) => return Err(error.into()),
        }

        // "Desktop Audio" and "Mic/Aux" are whole-system sound and the
        // person's microphone. Our scene collection has none, but if any
        // turned up, silence them: the room's voices must not loop back.
        let special = client.call("GetSpecialInputs", Value::Null)?;
        for name in special.as_object().into_iter().flat_map(|o| o.values()).filter_map(Value::as_str) {
            client.call("SetInputMute", json!({ "inputName": name, "inputMuted": true }))?;
        }

        let scenes = client.call("GetSceneList", Value::Null)?;
        let has_scene = scenes["scenes"].as_array().is_some_and(|list| list.iter().any(|scene| scene["sceneName"] == SCENE_NAME));
        if !has_scene {
            client.call("CreateScene", json!({ "sceneName": SCENE_NAME }))?;
        }
        client.call("SetCurrentProgramScene", json!({ "sceneName": SCENE_NAME }))?;

        // Start from nothing: captures from an earlier feed go.
        for name in [VIDEO_INPUT, AUDIO_INPUT] {
            Self::remove_input(&mut client, name)?;
        }

        let kinds = client.call("GetInputKindList", Value::Null)?;
        let kinds: Vec<String> = kinds["inputKinds"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect();
        let plan = capture::plan(os, &kinds, macos_major).map_err(ObsError::NoCapture)?;

        let created = Self::create_input(&mut client, VIDEO_INPUT, &plan.video_kind, plan.idle_settings())?;
        let scene_item = created["sceneItemId"].as_u64().unwrap_or(0);
        if plan.audio == Audio::WithVideo {
            // Quiet until something is picked.
            client.call("SetInputMute", json!({ "inputName": VIDEO_INPUT, "inputMuted": true }))?;
        }
        Ok(Director { client, plan, scene_item, last_bytes: None, screen_part: None })
    }

    fn ready_call(client: &mut ObsClient, request: &str, deadline: Instant) -> Result<Value, ObsError> {
        loop {
            match client.call(request, Value::Null) {
                Err(error) if error.is_code(status::NOT_READY) && Instant::now() < deadline => std::thread::sleep(Duration::from_millis(250)),
                other => return Ok(other?),
            }
        }
    }

    fn remove_input(client: &mut ObsClient, name: &str) -> Result<(), ObsError> {
        match client.call("RemoveInput", json!({ "inputName": name })) {
            Ok(_) => Ok(()),
            Err(error) if error.is_code(status::RESOURCE_NOT_FOUND) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    /// OBS removes an input a moment after saying so; a new one with the
    /// same name is refused (601) until it has. Try again for a short while.
    fn create_input(client: &mut ObsClient, name: &str, kind: &str, settings: Value) -> Result<Value, ObsError> {
        let request = json!({ "sceneName": SCENE_NAME, "inputName": name, "inputKind": kind, "inputSettings": settings, "sceneItemEnabled": true });
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match client.call("CreateInput", request.clone()) {
                Err(error) if error.is_code(status::RESOURCE_ALREADY_EXISTS) && Instant::now() < deadline => std::thread::sleep(Duration::from_millis(200)),
                other => return Ok(other?),
            }
        }
    }

    fn stop_and_wait(client: &mut ObsClient) -> Result<(), ObsError> {
        match client.call("StopStream", Value::Null) {
            Ok(_) => {}
            Err(error) if error.is_code(status::OUTPUT_NOT_RUNNING) => return Ok(()),
            Err(error) => return Err(error.into()),
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if client.call("GetStreamStatus", Value::Null)?["outputActive"].as_bool() != Some(true) {
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        Ok(())
    }

    pub fn plan(&self) -> &CapturePlan {
        &self.plan
    }

    /// What can be captured right now.
    pub fn targets(&mut self) -> Result<Vec<Target>, ObsError> {
        match &self.plan.picker {
            Picker::List { property } => {
                let request = json!({ "inputName": VIDEO_INPUT, "propertyName": property });
                let answer = self.client.call("GetInputPropertiesListPropertyItems", request)?;
                Ok(self.plan.targets(answer["propertyItems"].as_array().map(Vec::as_slice).unwrap_or_default()))
            }
            // The desktop asks the person itself when the input is created.
            Picker::SystemDialog => Ok(vec![Target { label: "Choose in the window your desktop opens".into(), value: json!("system-dialog") }]),
        }
    }

    /// Points the capture at `target`, scaled to fill the picture. Answers
    /// whether the game's sound is being sent.
    pub fn capture(&mut self, target: &Target, want_audio: bool) -> Result<bool, ObsError> {
        let settings = self.plan.video_settings(&target.value);
        self.client.call("SetInputSettings", json!({ "inputName": VIDEO_INPUT, "inputSettings": settings }))?;
        self.fit(None)?;

        match self.plan.audio.clone() {
            Audio::Separate { kind } => {
                Self::remove_input(&mut self.client, AUDIO_INPUT)?;
                if want_audio {
                    Self::create_input(&mut self.client, AUDIO_INPUT, &kind, self.plan.audio_settings(&target.value))?;
                }
                Ok(want_audio)
            }
            Audio::WithVideo => {
                self.client.call("SetInputMute", json!({ "inputName": VIDEO_INPUT, "inputMuted": !want_audio }))?;
                Ok(want_audio)
            }
            // On Linux the sound is added by `sound_from_device` or
            // `sound_from_app`, once it is known where the game's sound is.
            Audio::GameSink { .. } | Audio::PipewireApp { .. } => {
                Self::remove_input(&mut self.client, AUDIO_INPUT)?;
                Ok(false)
            }
            Audio::Unavailable { .. } => Ok(false),
        }
    }

    /// Fits the capture inside the picture whatever its size, after cutting
    /// `crop` off its sides (`SetSceneItemTransform`; bounds types are
    /// libobs's `obs_bounds_type`).
    fn fit(&mut self, crop: Option<Crop>) -> Result<(), ObsError> {
        let video = self.client.call("GetVideoSettings", Value::Null)?;
        let crop = crop.unwrap_or(Crop { left: 0, top: 0, right: 0, bottom: 0 });
        let transform = json!({
            "positionX": 0, "positionY": 0,
            "cropLeft": crop.left, "cropTop": crop.top, "cropRight": crop.right, "cropBottom": crop.bottom,
            "boundsType": "OBS_BOUNDS_SCALE_INNER", "boundsAlignment": 0,
            "boundsWidth": video["baseWidth"].as_u64().unwrap_or(1920),
            "boundsHeight": video["baseHeight"].as_u64().unwrap_or(1080),
        });
        self.client.call("SetSceneItemTransform", json!({ "sceneName": SCENE_NAME, "sceneItemId": self.scene_item, "sceneItemTransform": transform }))?;
        Ok(())
    }

    /// Whether OBS can draw the capture: a source it cannot draw has no
    /// size, and that is the only place OBS says so.
    pub fn has_picture(&mut self) -> Result<bool, ObsError> {
        let answer = self.client.call("GetSceneItemTransform", json!({ "sceneName": SCENE_NAME, "sceneItemId": self.scene_item }))?;
        let side = |name: &str| answer["sceneItemTransform"][name].as_f64().unwrap_or(0.0);
        Ok(side("sourceWidth") >= 1.0 && side("sourceHeight") >= 1.0)
    }

    /// Waits a short while for the capture to have a picture. A capture
    /// that works has one within a frame or two of being pointed.
    pub fn await_picture(&mut self, patience: Duration) -> Result<bool, ObsError> {
        let deadline = Instant::now() + patience;
        loop {
            if self.has_picture()? {
                return Ok(true);
            }
            if Instant::now() >= deadline {
                return Ok(false);
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// One look at what is being sent: a small screenshot of the scene.
    /// `Ok(None)` when this OBS will not say (it cannot make the screenshot).
    pub fn look(&mut self) -> Result<Option<Look>, ObsError> {
        if !self.has_picture()? {
            return Ok(Some(Look { picture: Picture::None, brightest: 0, print: 0 }));
        }
        let request = json!({ "sourceName": SCENE_NAME, "imageFormat": "bmp", "imageWidth": LOOK_SIZE.0, "imageHeight": LOOK_SIZE.1 });
        match self.client.call("GetSourceScreenshot", request) {
            Ok(answer) => Ok(answer["imageData"].as_str().and_then(picture::data_uri_bytes).and_then(|bytes| picture::look_at(&bytes))),
            Err(WsError::Refused { .. }) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    /// Whether the feed shows a part of the screen in place of the window.
    pub fn shows_screen_part(&self) -> bool {
        self.screen_part.is_some()
    }

    /// Swaps the window capture for OBS's screen capture, cut down to where
    /// the window is: for a machine on which OBS cannot draw the window
    /// itself (`crate::obs::picture`). Answers false, with the window capture
    /// back in place, when this OBS has no screen capture or the window is
    /// on none of its screens.
    pub fn capture_screen_part(&mut self, target: &Target, window: Rect) -> Result<bool, ObsError> {
        let Some(kind) = self.plan.screen_kind.clone() else { return Ok(false) };
        Self::remove_input(&mut self.client, VIDEO_INPUT)?;
        let created = Self::create_input(&mut self.client, VIDEO_INPUT, &kind, json!({ "show_cursor": true }))?;
        self.scene_item = created["sceneItemId"].as_u64().unwrap_or(0);
        // This list holds numbers, so asking for it is safe (see `capture`).
        let listed = self.client.call("GetInputPropertiesListPropertyItems", json!({ "inputName": VIDEO_INPUT, "propertyName": "screen" }))?;
        let screens = picture::parse_screens(listed["propertyItems"].as_array().map(Vec::as_slice).unwrap_or_default());
        let Some((screen, crop)) = picture::region_of(window, &screens) else {
            // Back to the window capture, which starts drawing by itself if
            // whatever kept it from drawing goes away.
            Self::remove_input(&mut self.client, VIDEO_INPUT)?;
            let created = Self::create_input(&mut self.client, VIDEO_INPUT, &self.plan.video_kind.clone(), self.plan.video_settings(&target.value))?;
            self.scene_item = created["sceneItemId"].as_u64().unwrap_or(0);
            self.fit(None)?;
            return Ok(false);
        };
        self.client.call("SetInputSettings", json!({ "inputName": VIDEO_INPUT, "inputSettings": self.plan.screen_settings(&screen) }))?;
        self.fit(Some(crop))?;
        self.screen_part = Some((screens, window));
        Ok(true)
    }

    /// While a part of the screen is shown: the window is now at `window`.
    /// Moves the cut with it. Nothing happens when it has not moved.
    pub fn follow_window(&mut self, window: Rect) -> Result<(), ObsError> {
        let Some((screens, last)) = self.screen_part.clone() else { return Ok(()) };
        if last == window {
            return Ok(());
        }
        if let Some((screen, crop)) = picture::region_of(window, &screens) {
            self.client.call("SetInputSettings", json!({ "inputName": VIDEO_INPUT, "inputSettings": self.plan.screen_settings(&screen) }))?;
            self.fit(Some(crop))?;
            self.screen_part = Some((screens, window));
        }
        Ok(())
    }

    /// Records a sound device that holds the game's sound and nothing else
    /// (`monitor` is the monitor of the sink `crate::sound` made).
    pub fn sound_from_device(&mut self, monitor: &str) -> Result<(), ObsError> {
        let Audio::GameSink { kind } = self.plan.audio.clone() else { return Ok(()) };
        Self::remove_input(&mut self.client, AUDIO_INPUT)?;
        Self::create_input(&mut self.client, AUDIO_INPUT, &kind, self.plan.sink_sound_settings(monitor))?;
        Ok(())
    }

    /// Records one application through the PipeWire plugin, by its name.
    pub fn sound_from_app(&mut self, app: &str) -> Result<(), ObsError> {
        let Audio::PipewireApp { kind } = self.plan.audio.clone() else { return Ok(()) };
        Self::remove_input(&mut self.client, AUDIO_INPUT)?;
        Self::create_input(&mut self.client, AUDIO_INPUT, &kind, self.plan.app_sound_settings(app))?;
        Ok(())
    }

    /// Starts the stream and waits until data is really leaving.
    pub fn start(&mut self, patience: Duration) -> Result<(), ObsError> {
        self.client.take_events();
        match self.client.call("StartStream", Value::Null) {
            Ok(_) => {}
            Err(error) if error.is_code(status::OUTPUT_RUNNING) => {}
            Err(error) => return Err(error.into()),
        }
        let deadline = Instant::now() + patience;
        loop {
            let status = self.client.call("GetStreamStatus", Value::Null)?;
            // "Active" comes before the connection is up; bytes only flow
            // once the other side is really there.
            if status["outputActive"].as_bool() == Some(true) && status["outputBytes"].as_u64().unwrap_or(0) > 0 {
                self.last_bytes = None;
                return Ok(());
            }
            let stopped = self.client.take_events().iter().any(|e| e.kind == "StreamStateChanged" && e.data["outputState"] == "OBS_WEBSOCKET_OUTPUT_STOPPED");
            if stopped {
                return Err(ObsError::DidNotStart("The room's media server did not accept the stream.".into()));
            }
            if Instant::now() >= deadline {
                let _ = Self::stop_and_wait(&mut self.client);
                return Err(ObsError::DidNotStart("No connection to the room's media server could be made in time.".into()));
            }
            std::thread::sleep(Duration::from_millis(500));
        }
    }

    /// How the stream is doing. `Ok(None)` when it is no longer running.
    pub fn health(&mut self) -> Result<Option<Health>, ObsError> {
        let status = self.client.call("GetStreamStatus", Value::Null)?;
        self.client.take_events();
        if status["outputActive"].as_bool() != Some(true) {
            return Ok(None);
        }
        let bytes = status["outputBytes"].as_u64().unwrap_or(0);
        let now = Instant::now();
        let bitrate_kbps = match self.last_bytes {
            Some((then, before)) if now > then && bytes >= before => {
                let seconds = now.duration_since(then).as_secs_f64();
                ((bytes - before) as f64 * 8.0 / 1000.0 / seconds).round() as u32
            }
            _ => 0,
        };
        self.last_bytes = Some((now, bytes));
        let reconnecting = status["outputReconnecting"].as_bool() == Some(true);
        Ok(Some(Health {
            connected: !reconnecting,
            reconnecting,
            bitrate_kbps,
            dropped_frames: status["outputSkippedFrames"].as_u64().unwrap_or(0),
            total_frames: status["outputTotalFrames"].as_u64().unwrap_or(0),
            seconds: status["outputDuration"].as_u64().unwrap_or(0) / 1000,
        }))
    }

    pub fn stop_stream(&mut self) -> Result<(), ObsError> {
        Self::stop_and_wait(&mut self.client)
    }

    /// Puts OBS back on the profile and scene collection the person had
    /// selected, so their next start of OBS looks as they left it. Best
    /// effort: a name that no longer exists is simply refused by OBS.
    pub fn select_again(&mut self, selection: &Selection) {
        if let Some(name) = &selection.scene_collection {
            let _ = self.client.call("SetCurrentSceneCollection", json!({ "sceneCollectionName": name }));
        }
        if let Some(name) = &selection.profile {
            let _ = self.client.call("SetCurrentProfile", json!({ "profileName": name }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secret::Secret;
    use crate::testkit::FakeObs;

    fn settings() -> StreamSettings {
        StreamSettings { whip_url: "https://live.example.com/w".into(), stream_key: Secret::new("key-0123456789abcdef"), video_kbps: 8000, fps: (60, 1) }
    }

    fn connect(obs: &FakeObs) -> ObsClient {
        ObsClient::connect(obs.port(), None, Duration::from_secs(5)).unwrap()
    }

    #[test]
    fn prepares_obs_and_lists_windows() {
        let obs = FakeObs::start(None);
        obs.change(|s| s.not_ready = 2);
        let mut director = Director::prepare(connect(&obs), Os::Linux, None, &settings()).unwrap();
        let targets = director.targets().unwrap();
        assert_eq!(targets.iter().map(|t| t.label.as_str()).collect::<Vec<_>>(), ["Factorio", "Terminal"]);

        let state = obs.state();
        let service = state.service.unwrap();
        assert_eq!(service["streamServiceType"], "whip_custom");
        assert_eq!(service["streamServiceSettings"]["server"], "https://live.example.com/w");
        assert_eq!(service["streamServiceSettings"]["bearer_token"], "key-0123456789abcdef");
        assert_eq!(state.inputs[VIDEO_INPUT].kind, "xcomposite_input");
        assert_eq!(state.program_scene.as_deref(), Some("Game"));
        // Nothing was started yet: an empty scene is never sent.
        assert_eq!(state.starts, 0);
    }

    #[test]
    fn captures_a_window_fits_it_and_goes_live() {
        let obs = FakeObs::start(None);
        let mut director = Director::prepare(connect(&obs), Os::Linux, None, &settings()).unwrap();
        let target = director.targets().unwrap().remove(0);
        let audio = director.capture(&target, true).unwrap();
        assert!(!audio, "on Linux the sound is added separately");
        director.start(Duration::from_secs(5)).unwrap();

        let state = obs.state();
        assert_eq!(state.inputs[VIDEO_INPUT].settings["capture_window"], "4194311\r\nFactorio\r\nfactorio");
        assert_eq!(state.transforms[0]["sceneItemTransform"]["boundsType"], "OBS_BOUNDS_SCALE_INNER");
        assert_eq!(state.transforms[0]["sceneItemTransform"]["boundsWidth"], 1920);
        assert!(state.streaming);
        assert!(!state.inputs.contains_key(AUDIO_INPUT));

        director.health().unwrap();
        std::thread::sleep(Duration::from_millis(50));
        let health = director.health().unwrap().unwrap();
        assert!(health.connected);
        assert!(health.bitrate_kbps > 0);
        assert_eq!(health.dropped_frames, 3);

        director.stop_stream().unwrap();
        assert_eq!(director.health().unwrap(), None);
        assert_eq!(obs.state().stops, 1);
    }

    #[test]
    fn windows_adds_the_games_own_sound_and_can_leave_it_out() {
        let obs = FakeObs::start(None);
        obs.change(|s| {
            s.kinds = ["window_capture", "wasapi_output_capture", "wasapi_process_output_capture"].map(String::from).to_vec();
            s.windows = vec![("[factorio.exe]: Factorio".into(), json!("Factorio:SDL_app:factorio.exe"))];
        });
        let mut director = Director::prepare(connect(&obs), Os::Windows, None, &settings()).unwrap();
        let target = director.targets().unwrap().remove(0);
        assert!(director.capture(&target, true).unwrap());
        let state = obs.state();
        assert_eq!(state.inputs[VIDEO_INPUT].settings["window"], "Factorio:SDL_app:factorio.exe");
        assert_eq!(state.inputs[AUDIO_INPUT].kind, "wasapi_process_output_capture");
        assert_eq!(state.inputs[AUDIO_INPUT].settings["window"], "Factorio:SDL_app:factorio.exe");
        // Whole-system sound is never created.
        assert!(state.inputs.values().all(|input| input.kind != "wasapi_output_capture"));

        assert!(!director.capture(&target, false).unwrap());
        assert!(!obs.state().inputs.contains_key(AUDIO_INPUT));
    }

    #[test]
    fn linux_records_the_games_own_sink_and_never_the_default_device() {
        let obs = FakeObs::start(None);
        let mut director = Director::prepare(connect(&obs), Os::Linux, None, &settings()).unwrap();
        let target = director.targets().unwrap().remove(0);
        director.capture(&target, true).unwrap();
        director.sound_from_device("smashclips_game.monitor").unwrap();
        let state = obs.state();
        assert_eq!(state.inputs[AUDIO_INPUT].kind, "pulse_output_capture");
        assert_eq!(state.inputs[AUDIO_INPUT].settings, json!({ "device_id": "smashclips_game.monitor" }));
        // The plugin's way does nothing on an OBS without the plugin.
        director.sound_from_app("factorio").unwrap();
        assert_eq!(obs.state().inputs[AUDIO_INPUT].kind, "pulse_output_capture");
        // Capturing again (another window) starts from no sound.
        director.capture(&target, true).unwrap();
        assert!(!obs.state().inputs.contains_key(AUDIO_INPUT));
    }

    #[test]
    fn linux_with_the_plugin_records_the_application_by_name() {
        let obs = FakeObs::start(None);
        obs.change(|s| s.kinds.push("pipewire_audio_application_capture".into()));
        let mut director = Director::prepare(connect(&obs), Os::Linux, None, &settings()).unwrap();
        let target = director.targets().unwrap().remove(0);
        director.capture(&target, true).unwrap();
        director.sound_from_device("smashclips_game.monitor").unwrap();
        assert!(!obs.state().inputs.contains_key(AUDIO_INPUT), "no device is recorded when the plugin is there");
        director.sound_from_app("factorio").unwrap();
        director.sound_from_app("Factorio.bin").unwrap();
        let state = obs.state();
        assert_eq!(state.inputs[AUDIO_INPUT].kind, "pipewire_audio_application_capture");
        assert_eq!(state.inputs[AUDIO_INPUT].settings["TargetName"], "Factorio.bin");
        assert_eq!(state.inputs[AUDIO_INPUT].settings["CaptureMode"], 0);
    }

    #[test]
    fn macos_sound_rides_on_the_window_capture_and_starts_muted() {
        let obs = FakeObs::start(None);
        obs.change(|s| {
            s.kinds = ["screen_capture", "coreaudio_output_capture"].map(String::from).to_vec();
            s.windows = vec![("[Factorio] Factorio".into(), json!(4711))];
        });
        let mut director = Director::prepare(connect(&obs), Os::MacOs, Some(14), &settings()).unwrap();
        assert!(obs.state().inputs[VIDEO_INPUT].muted);
        assert_eq!(obs.state().inputs[VIDEO_INPUT].settings["type"], 1);
        let target = director.targets().unwrap().remove(0);
        assert!(director.capture(&target, true).unwrap());
        let state = obs.state();
        assert!(!state.inputs[VIDEO_INPUT].muted);
        assert_eq!(state.inputs[VIDEO_INPUT].settings["window"], 4711);
        assert!(!director.capture(&target, false).unwrap());
        assert!(obs.state().inputs[VIDEO_INPUT].muted);
        // The lists that crash OBS were never asked for.
        assert!(state.list_requests.iter().all(|property| property == "window"));
    }

    #[test]
    fn system_sound_and_microphone_are_muted_if_obs_has_them() {
        let obs = FakeObs::start(None);
        obs.change(|s| {
            s.special_inputs.insert("desktop1".into(), "Desktop Audio".into());
            s.special_inputs.insert("mic1".into(), "Mic/Aux".into());
        });
        Director::prepare(connect(&obs), Os::Linux, None, &settings()).unwrap();
        let state = obs.state();
        assert!(state.inputs["Desktop Audio"].muted);
        assert!(state.inputs["Mic/Aux"].muted);
    }

    #[test]
    fn leaves_an_obs_showing_the_persons_own_scenes_alone() {
        let obs = FakeObs::start(None);
        obs.change(|s| s.scene_collection = "Friday stream".into());
        let error = Director::prepare(connect(&obs), Os::Linux, None, &settings()).err().unwrap();
        assert!(matches!(error, ObsError::NotOurs));
        let state = obs.state();
        assert!(state.service.is_none());
        assert!(state.inputs.is_empty());
        assert!(!state.requests.iter().any(|r| r.starts_with("Set") || r.starts_with("Create") || r.starts_with("Remove")));
    }

    #[test]
    fn refuses_an_old_obs_and_one_without_whip() {
        let old = FakeObs::start(None);
        old.change(|s| s.version = "29.1.3".into());
        assert!(matches!(Director::prepare(connect(&old), Os::Linux, None, &settings()), Err(ObsError::TooOld(_))));

        let no_whip = FakeObs::start(None);
        no_whip.change(|s| s.has_whip = false);
        assert!(matches!(Director::prepare(connect(&no_whip), Os::Linux, None, &settings()), Err(ObsError::NoWhip)));
    }

    #[test]
    fn a_stream_left_running_is_stopped_before_the_key_changes() {
        let obs = FakeObs::start(None);
        obs.change(|s| s.streaming = true);
        Director::prepare(connect(&obs), Os::Linux, None, &settings()).unwrap();
        let state = obs.state();
        assert_eq!(state.stops, 1);
        assert!(state.service.is_some());
    }

    #[test]
    fn a_stream_that_does_not_get_going_is_an_error() {
        let obs = FakeObs::start(None);
        obs.change(|s| s.stream_fails = true);
        let mut director = Director::prepare(connect(&obs), Os::Linux, None, &settings()).unwrap();
        let target = director.targets().unwrap().remove(0);
        director.capture(&target, false).unwrap();
        assert!(matches!(director.start(Duration::from_secs(5)), Err(ObsError::DidNotStart(_))));
    }

    #[test]
    fn a_capture_obs_can_draw_has_a_picture_and_a_look_tells_black_from_moving() {
        let obs = FakeObs::start(None);
        let mut director = Director::prepare(connect(&obs), Os::Linux, None, &settings()).unwrap();
        // Before a window is picked there is nothing to draw.
        assert!(!director.has_picture().unwrap());
        assert_eq!(director.look().unwrap().unwrap().picture, Picture::None);

        let target = director.targets().unwrap().remove(0);
        director.capture(&target, false).unwrap();
        assert!(director.await_picture(Duration::from_secs(1)).unwrap());
        let (first, second) = (director.look().unwrap().unwrap(), director.look().unwrap().unwrap());
        assert_eq!(first.picture, Picture::Showing);
        assert_ne!(first.print, second.print, "the fake's picture moves");

        obs.change(|s| s.still = true);
        let (first, second) = (director.look().unwrap().unwrap(), director.look().unwrap().unwrap());
        assert_eq!(first.print, second.print);

        obs.change(|s| s.level = 0);
        assert_eq!(director.look().unwrap().unwrap().picture, Picture::Black);
    }

    #[test]
    fn a_window_obs_cannot_draw_is_swapped_for_its_part_of_the_screen() {
        let obs = FakeObs::start(None);
        obs.change(|s| {
            s.pictureless = vec!["xcomposite_input".into()];
            s.screens = vec![("DP-1 (2560x1440 @ 0,0)".into(), json!(0)), ("HDMI-1 (1920x1080 @ 2560,0)".into(), json!(1))];
        });
        let mut director = Director::prepare(connect(&obs), Os::Linux, None, &settings()).unwrap();
        let target = director.targets().unwrap().remove(0);
        director.capture(&target, false).unwrap();
        assert!(!director.await_picture(Duration::from_millis(150)).unwrap());

        // The window is on the second screen.
        let window = Rect { x: 2660, y: 50, width: 1280, height: 720 };
        assert!(director.capture_screen_part(&target, window).unwrap());
        assert!(director.shows_screen_part());
        assert!(director.await_picture(Duration::from_secs(1)).unwrap());
        let state = obs.state();
        assert_eq!(state.inputs[VIDEO_INPUT].kind, "xshm_input_v2");
        assert_eq!(state.inputs[VIDEO_INPUT].settings["screen"], 1);
        let transform = &state.transforms.last().unwrap()["sceneItemTransform"];
        assert_eq!((transform["cropLeft"].as_i64(), transform["cropTop"].as_i64(), transform["cropRight"].as_i64(), transform["cropBottom"].as_i64()), (Some(100), Some(50), Some(540), Some(310)));
        assert_eq!(transform["boundsType"], "OBS_BOUNDS_SCALE_INNER");

        // The window is dragged to the first screen: the cut goes with it.
        let before = state.transforms.len();
        director.follow_window(Rect { x: 0, y: 0, width: 1280, height: 720 }).unwrap();
        let state = obs.state();
        assert_eq!(state.inputs[VIDEO_INPUT].settings["screen"], 0);
        assert_eq!(state.transforms.last().unwrap()["sceneItemTransform"]["cropRight"], 1280);
        // A window that has not moved changes nothing.
        director.follow_window(Rect { x: 0, y: 0, width: 1280, height: 720 }).unwrap();
        assert_eq!(obs.state().transforms.len(), before + 1);
    }

    #[test]
    fn a_window_on_no_screen_keeps_the_window_capture() {
        let obs = FakeObs::start(None);
        obs.change(|s| s.pictureless = vec!["xcomposite_input".into()]);
        let mut director = Director::prepare(connect(&obs), Os::Linux, None, &settings()).unwrap();
        let target = director.targets().unwrap().remove(0);
        director.capture(&target, false).unwrap();
        assert!(!director.capture_screen_part(&target, Rect { x: 9000, y: 9000, width: 640, height: 360 }).unwrap());
        assert!(!director.shows_screen_part());
        let state = obs.state();
        assert_eq!(state.inputs[VIDEO_INPUT].kind, "xcomposite_input");
        assert_eq!(state.inputs[VIDEO_INPUT].settings["capture_window"], "4194311\r\nFactorio\r\nfactorio");
    }

    #[test]
    fn selects_the_persons_profile_and_scenes_again() {
        let obs = FakeObs::start(None);
        let mut director = Director::prepare(connect(&obs), Os::Linux, None, &settings()).unwrap();
        director.select_again(&Selection { profile: Some("My Stream".into()), scene_collection: Some("Friday".into()) });
        let state = obs.state();
        assert_eq!(state.profile, "My Stream");
        assert_eq!(state.scene_collection, "Friday");
    }
}
