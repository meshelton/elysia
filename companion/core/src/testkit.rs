//! Stand-ins for the two things the companion talks to: the site and OBS.
//!
//! - [`FakeSite`] answers the companion routes of the contract, and has a
//!   WHIP endpoint that notes what OBS sends it.
//! - [`FakeObs`] speaks enough of the obs-websocket protocol to be driven
//!   through a whole feed.
//!
//! The crate's tests use both. `examples/fake_site.rs` runs the site on its
//! own for the Docker test, where the OBS is a real one.

use crate::link::Site;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// A new empty folder under the system's temporary folder.
pub fn temp_dir(name: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let unique = format!("smashclips-companion-{name}-{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::Relaxed));
    let dir = std::env::temp_dir().join(unique);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("a temporary folder");
    dir
}

/// A port nothing is listening on right now.
pub fn free_port() -> u16 {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("a free port").local_addr().expect("an address").port()
}

// ------------------------------------------------------------------ site

/// One SDP offer that reached the WHIP endpoint.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WhipOffer {
    /// Whether the `Authorization` header was `Bearer <the stream key>`.
    pub right_key: bool,
    pub content_type: String,
    pub has_h264: bool,
    pub has_opus: bool,
    pub bytes: usize,
}

#[derive(Clone, Debug)]
pub struct SiteState {
    pub code: String,
    pub stream_key: String,
    pub feed_token: String,
    pub whip_url: Option<String>,
    pub claimed: bool,
    pub ended_by_companion: bool,
    pub night_over: bool,
    pub media_off: bool,
    pub claims: u32,
    pub status_checks: u32,
    pub deletes: u32,
    pub offers: Vec<WhipOffer>,
    pub whip_deletes: u32,
}

#[derive(Clone)]
pub struct FakeSite {
    port: u16,
    state: Arc<Mutex<SiteState>>,
}

struct Request {
    method: String,
    path: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

fn read_request(stream: &mut TcpStream) -> Option<Request> {
    let mut reader = BufReader::new(stream);
    let mut first = String::new();
    reader.read_line(&mut first).ok()?;
    let mut parts = first.split_whitespace();
    let (method, path) = (parts.next()?.to_string(), parts.next()?.to_string());
    let mut headers = BTreeMap::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).ok()?;
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_lowercase(), value.trim().to_string());
        }
    }
    let length = headers.get("content-length").and_then(|v| v.parse::<usize>().ok()).unwrap_or(0);
    let mut body = vec![0; length.min(1 << 20)];
    reader.read_exact(&mut body).ok()?;
    Some(Request { method, path, headers, body })
}

fn respond(stream: &mut TcpStream, status: u16, headers: &[(&str, String)], body: &str) {
    let reason = match status {
        200 => "OK",
        201 => "Created",
        401 => "Unauthorized",
        404 => "Not Found",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let mut out = format!("HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n", body.len());
    for (name, value) in headers {
        out.push_str(&format!("{name}: {value}\r\n"));
    }
    out.push_str("\r\n");
    out.push_str(body);
    let _ = stream.write_all(out.as_bytes());
    let _ = stream.flush();
}

/// A reply that a WebRTC library accepts as an answer to `offer`: the same
/// media lines, received instead of sent, with made-up connection details
/// and no addresses. OBS then tries to connect to nobody, which is enough
/// to see that it got this far.
pub fn sdp_answer(offer: &str) -> String {
    let mut answer = String::new();
    for line in offer.lines() {
        let line = line.trim_end();
        let replaced = if line.starts_with("a=setup:") {
            "a=setup:passive".to_string()
        } else if line.starts_with("a=ice-ufrag:") {
            "a=ice-ufrag:fake".to_string()
        } else if line.starts_with("a=ice-pwd:") {
            "a=ice-pwd:fakefakefakefakefakefake".to_string()
        } else if line.starts_with("a=fingerprint:") {
            format!("a=fingerprint:sha-256 {}", ["AB"; 32].join(":"))
        } else if line == "a=sendonly" || line == "a=sendrecv" {
            "a=recvonly".to_string()
        } else if line.starts_with("a=candidate:") || line.starts_with("a=end-of-candidates") || line.starts_with("a=ssrc") || line.starts_with("a=msid") {
            continue;
        } else {
            line.to_string()
        };
        answer.push_str(&replaced);
        answer.push_str("\r\n");
    }
    answer
}

impl FakeSite {
    /// Starts on a free port of this machine.
    pub fn start() -> FakeSite {
        FakeSite::start_on(0)
    }

    pub fn start_on(port: u16) -> FakeSite {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).expect("a port for the fake site");
        let port = listener.local_addr().expect("an address").port();
        let state = Arc::new(Mutex::new(SiteState {
            code: "one-time-code-123".into(),
            stream_key: "stream-key-0123456789abcdef".into(),
            feed_token: "feed-token-0123456789abcdef".into(),
            whip_url: None,
            claimed: false,
            ended_by_companion: false,
            night_over: false,
            media_off: false,
            claims: 0,
            status_checks: 0,
            deletes: 0,
            offers: Vec::new(),
            whip_deletes: 0,
        }));
        let site = FakeSite { port, state };
        let serving = site.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let site = serving.clone();
                std::thread::spawn(move || site.serve(stream));
            }
        });
        site
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn site(&self) -> Site {
        Site::parse(&format!("http://127.0.0.1:{}", self.port)).expect("a local site")
    }

    pub fn code(&self) -> String {
        self.state().code
    }

    /// The link the room page would open.
    pub fn link(&self) -> String {
        let site: String = url::form_urlencoded::byte_serialize(self.site().origin().as_bytes()).collect();
        format!("smashclips://feed?site={site}&code={}", self.code())
    }

    pub fn state(&self) -> SiteState {
        self.state.lock().unwrap().clone()
    }

    /// An admin pressed "Stop for the night".
    pub fn end_the_night(&self) {
        self.state.lock().unwrap().night_over = true;
    }

    pub fn set_media_off(&self, off: bool) {
        self.state.lock().unwrap().media_off = off;
    }

    /// The key OBS must present, when a real media server issued it.
    pub fn set_stream_key(&self, key: &str) {
        self.state.lock().unwrap().stream_key = key.into();
    }

    pub fn set_whip_url(&self, url: &str) {
        self.state.lock().unwrap().whip_url = Some(url.into());
    }

    fn serve(&self, mut stream: TcpStream) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
        let Some(request) = read_request(&mut stream) else { return };
        let mut state = self.state.lock().unwrap();
        let bearer = request.headers.get("authorization").and_then(|v| v.strip_prefix("Bearer ")).unwrap_or_default().to_string();
        let token_ok = state.claimed && !state.ended_by_companion && bearer == state.feed_token;
        let json_type = [("Content-Type", "application/json".to_string())];

        match (request.method.as_str(), request.path.as_str()) {
            ("POST", "/api/companion/feeds") => {
                let code = serde_json::from_slice::<Value>(&request.body).ok().and_then(|v| v["code"].as_str().map(str::to_string));
                if state.media_off {
                    respond(&mut stream, 503, &[], "");
                } else if state.claimed || code.as_deref() != Some(state.code.as_str()) {
                    respond(&mut stream, 401, &[], "");
                } else {
                    state.claimed = true;
                    state.claims += 1;
                    let feed = json!({
                        "label": "Factorio",
                        "ownerName": "Sam",
                        "whipUrl": state.whip_url.clone().unwrap_or_else(|| format!("http://127.0.0.1:{}/w", self.port)),
                        "streamKey": state.stream_key,
                        "feedToken": state.feed_token,
                        "videoBitrateKbps": 8000,
                        "fps": 60,
                    });
                    respond(&mut stream, 200, &json_type, &feed.to_string());
                }
            }
            ("GET", "/api/companion/feed") if token_ok => {
                state.status_checks += 1;
                let body = json!({ "state": if state.night_over { "ended" } else { "live" } });
                respond(&mut stream, 200, &json_type, &body.to_string());
            }
            ("DELETE", "/api/companion/feed") if token_ok => {
                state.deletes += 1;
                state.ended_by_companion = true;
                respond(&mut stream, 200, &json_type, "{}");
            }
            (_, "/api/companion/feed") => respond(&mut stream, 401, &[], ""),
            ("POST", "/w") => {
                let offer = String::from_utf8_lossy(&request.body).into_owned();
                let right_key = bearer == state.stream_key;
                state.offers.push(WhipOffer {
                    right_key,
                    content_type: request.headers.get("content-type").cloned().unwrap_or_default(),
                    has_h264: offer.contains("H264/90000"),
                    has_opus: offer.to_lowercase().contains("opus/48000"),
                    bytes: offer.len(),
                });
                if !right_key {
                    respond(&mut stream, 401, &[], "");
                } else {
                    let headers = [("Content-Type", "application/sdp".to_string()), ("Location", "/w/resource-1".to_string())];
                    respond(&mut stream, 201, &headers, &sdp_answer(&offer));
                }
            }
            ("DELETE", "/w/resource-1") => {
                state.whip_deletes += 1;
                respond(&mut stream, 200, &[], "");
            }
            _ => respond(&mut stream, 404, &[], ""),
        }
    }
}

// ------------------------------------------------------------------- OBS

#[derive(Clone, Debug, PartialEq)]
pub struct FakeInput {
    pub kind: String,
    pub settings: Value,
    pub muted: bool,
}

/// What the fake OBS is like, and what has been done to it.
#[derive(Clone, Debug)]
pub struct ObsState {
    pub version: String,
    pub profile: String,
    pub scene_collection: String,
    pub kinds: Vec<String>,
    /// What the window list offers: (name, value).
    pub windows: Vec<(String, Value)>,
    /// Whether this build has the WHIP service.
    pub has_whip: bool,
    pub service: Option<Value>,
    /// Global audio devices, by channel name (`desktop1`, `mic1`, …).
    pub special_inputs: BTreeMap<String, String>,
    pub scenes: Vec<String>,
    pub program_scene: Option<String>,
    pub inputs: BTreeMap<String, FakeInput>,
    pub transforms: Vec<Value>,
    pub streaming: bool,
    /// The stream never gets going: it stops right after starting.
    pub stream_fails: bool,
    pub bytes_sent: u64,
    pub starts: u32,
    pub stops: u32,
    /// How many requests are answered "not ready" first.
    pub not_ready: u32,
    /// Every request type received, in order.
    pub requests: Vec<String>,
    /// Every property a list was asked for.
    pub list_requests: Vec<String>,
    /// Input kinds this OBS cannot draw: their sources have no size and
    /// the scene is black, as `xcomposite_input` is without a graphics
    /// driver that can read a window's picture.
    pub pictureless: Vec<String>,
    /// How bright the captured picture is; 0 is a black picture.
    pub level: u8,
    /// The captured picture does not change from one look to the next.
    pub still: bool,
    /// How many screenshots were asked for.
    pub shots: u32,
    /// What the screen capture's `screen` list offers: (name, value).
    pub screens: Vec<(String, Value)>,
}

impl ObsState {
    /// Whether the video input has a picture: OBS can draw its kind, and it
    /// has been pointed at something.
    fn video_has_picture(&self) -> bool {
        let Some(input) = self.inputs.get(crate::obs::capture::VIDEO_INPUT) else { return false };
        if self.pictureless.contains(&input.kind) {
            return false;
        }
        match input.kind.as_str() {
            "xcomposite_input" => input.settings["capture_window"].as_str().is_some_and(|w| !w.is_empty() && w != crate::obs::capture::NO_WINDOW_YET),
            kind if kind.starts_with("xshm_input") => input.settings["screen"].as_i64().is_some_and(|screen| screen >= 0),
            _ => true,
        }
    }
}

pub struct FakeObs {
    port: u16,
    state: Arc<Mutex<ObsState>>,
    quit: Arc<AtomicBool>,
}

fn ok(data: Value) -> Result<Value, (u64, String)> {
    Ok(data)
}

fn refuse(code: u64, comment: &str) -> Result<Value, (u64, String)> {
    Err((code, comment.to_string()))
}

impl FakeObs {
    /// Starts on a free port, on the companion's own profile and scene
    /// collection, as an OBS the companion started would be.
    pub fn start(password: Option<&str>) -> FakeObs {
        FakeObs::start_on(0, password)
    }

    pub fn start_on(port: u16, password: Option<&str>) -> FakeObs {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).expect("a port for the fake OBS");
        let port = listener.local_addr().expect("an address").port();
        listener.set_nonblocking(true).expect("a listener that can be polled");
        let state = Arc::new(Mutex::new(ObsState {
            version: "33.0.3".into(),
            profile: crate::OBS_NAME.into(),
            scene_collection: crate::OBS_NAME.into(),
            kinds: ["image_source", "xshm_input_v2", "xcomposite_input", "pulse_output_capture"].map(String::from).to_vec(),
            windows: vec![
                ("Factorio".into(), json!("4194311\r\nFactorio\r\nfactorio")),
                ("Terminal".into(), json!("6291463\r\nTerminal\r\nxterm")),
            ],
            has_whip: true,
            service: None,
            special_inputs: BTreeMap::new(),
            scenes: vec!["Game".into()],
            program_scene: Some("Game".into()),
            inputs: BTreeMap::new(),
            transforms: Vec::new(),
            streaming: false,
            stream_fails: false,
            bytes_sent: 0,
            starts: 0,
            stops: 0,
            not_ready: 0,
            requests: Vec::new(),
            list_requests: Vec::new(),
            pictureless: Vec::new(),
            level: 120,
            still: false,
            shots: 0,
            screens: vec![("screen (1920x1080 @ 0,0)".into(), json!(0))],
        }));
        let quit = Arc::new(AtomicBool::new(false));
        let password = password.map(str::to_string);
        let (thread_state, thread_quit) = (state.clone(), quit.clone());
        std::thread::spawn(move || {
            while !thread_quit.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let (state, quit, password) = (thread_state.clone(), thread_quit.clone(), password.clone());
                        std::thread::spawn(move || {
                            let _ = serve_obs(stream, state, quit, password);
                        });
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(10)),
                }
            }
        });
        FakeObs { port, state, quit }
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn state(&self) -> ObsState {
        self.state.lock().unwrap().clone()
    }

    /// Changes what the fake OBS is like.
    pub fn change(&self, f: impl FnOnce(&mut ObsState)) {
        f(&mut self.state.lock().unwrap());
    }

    /// The person closes OBS: connections end and the port stops answering.
    pub fn quit(&self) {
        self.quit.store(true, Ordering::Relaxed);
        // Give the serving threads a moment to see it and hang up.
        std::thread::sleep(Duration::from_millis(150));
    }
}

impl Drop for FakeObs {
    fn drop(&mut self) {
        self.quit.store(true, Ordering::Relaxed);
    }
}

fn serve_obs(stream: TcpStream, state: Arc<Mutex<ObsState>>, quit: Arc<AtomicBool>, password: Option<String>) -> Result<(), tungstenite::Error> {
    stream.set_nonblocking(false)?;
    let mut socket = tungstenite::accept(stream).map_err(|_| tungstenite::Error::ConnectionClosed)?;
    let send = |socket: &mut tungstenite::WebSocket<TcpStream>, op: u64, d: Value| socket.send(tungstenite::Message::text(json!({ "op": op, "d": d }).to_string()));

    let (salt, challenge) = ("c2FsdHNhbHRzYWx0", "Y2hhbGxlbmdlY2hhbGxlbmdl");
    let mut hello = json!({ "obsWebSocketVersion": "5.6.3", "rpcVersion": 1 });
    if password.is_some() {
        hello["authentication"] = json!({ "challenge": challenge, "salt": salt });
    }
    send(&mut socket, 0, hello)?;

    let identify: Value = match socket.read()? {
        tungstenite::Message::Text(text) => serde_json::from_str(text.as_str()).unwrap_or(Value::Null),
        _ => return Ok(()),
    };
    if let Some(password) = &password {
        let expected = crate::obs::ws::auth_string(password, salt, challenge);
        if identify["op"] != 1 || identify["d"]["authentication"].as_str() != Some(&expected) {
            // WebSocketCloseCode::AuthenticationFailed
            let frame = tungstenite::protocol::CloseFrame { code: 4009.into(), reason: "Authentication failed.".into() };
            let _ = socket.close(Some(frame));
            let _ = socket.flush();
            return Ok(());
        }
    }
    send(&mut socket, 2, json!({ "negotiatedRpcVersion": 1 }))?;

    socket.get_ref().set_read_timeout(Some(Duration::from_millis(50)))?;
    loop {
        if quit.load(Ordering::Relaxed) {
            let _ = send(&mut socket, 5, json!({ "eventType": "ExitStarted", "eventIntent": 1 }));
            let _ = socket.close(None);
            let _ = socket.flush();
            return Ok(());
        }
        let text = match socket.read() {
            Ok(tungstenite::Message::Text(text)) => text,
            Ok(tungstenite::Message::Close(_)) => return Ok(()),
            Ok(_) => continue,
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => continue,
            Err(e) => return Err(e),
        };
        let message: Value = serde_json::from_str(text.as_str()).unwrap_or(Value::Null);
        if message["op"] != 6 {
            continue;
        }
        let request = message["d"]["requestType"].as_str().unwrap_or_default().to_string();
        let id = message["d"]["requestId"].clone();
        let data = message["d"].get("requestData").cloned().unwrap_or(Value::Null);

        let mut events = Vec::new();
        let result = handle_request(&mut state.lock().unwrap(), &request, &data, &mut events);
        let (status, response) = match result {
            Ok(data) => (json!({ "result": true, "code": 100 }), data),
            Err((code, comment)) => (json!({ "result": false, "code": code, "comment": comment }), Value::Null),
        };
        let mut answer = json!({ "requestType": request, "requestId": id, "requestStatus": status });
        if !response.is_null() {
            answer["responseData"] = response;
        }
        // Real OBS sends the events of a request around its answer; putting
        // them first makes sure the client copes with that order.
        for (kind, data) in events {
            send(&mut socket, 5, json!({ "eventType": kind, "eventIntent": 64, "eventData": data }))?;
        }
        send(&mut socket, 7, answer)?;
    }
}

fn handle_request(state: &mut ObsState, request: &str, data: &Value, events: &mut Vec<(String, Value)>) -> Result<Value, (u64, String)> {
    state.requests.push(request.to_string());
    if state.not_ready > 0 {
        state.not_ready -= 1;
        return refuse(207, "OBS is not ready to perform the request.");
    }
    let text = |name: &str| data[name].as_str().unwrap_or_default().to_string();
    match request {
        "GetVersion" => ok(json!({ "obsVersion": state.version, "obsWebSocketVersion": "5.6.3", "rpcVersion": 1, "platform": "arch", "platformDescription": "Arch Linux" })),
        "GetProfileList" => ok(json!({ "currentProfileName": state.profile, "profiles": [state.profile] })),
        "GetSceneCollectionList" => ok(json!({ "currentSceneCollectionName": state.scene_collection, "sceneCollections": [state.scene_collection] })),
        "SetCurrentProfile" => {
            state.profile = text("profileName");
            ok(Value::Null)
        }
        "SetCurrentSceneCollection" => {
            state.scene_collection = text("sceneCollectionName");
            ok(Value::Null)
        }
        "SetStreamServiceSettings" => {
            if state.streaming {
                return refuse(500, "You cannot change stream service settings while streaming.");
            }
            if text("streamServiceType") == "whip_custom" && !state.has_whip {
                return refuse(700, "Failed to create the stream service with the requested streamServiceType. It may be an invalid type.");
            }
            state.service = Some(data.clone());
            ok(Value::Null)
        }
        "GetSpecialInputs" => {
            let name = |channel: &str| state.special_inputs.get(channel).map(|n| json!(n)).unwrap_or(Value::Null);
            ok(json!({ "desktop1": name("desktop1"), "desktop2": name("desktop2"), "mic1": name("mic1"), "mic2": name("mic2"), "mic3": name("mic3"), "mic4": name("mic4") }))
        }
        "SetInputMute" => {
            let name = text("inputName");
            let muted = data["inputMuted"].as_bool().unwrap_or(false);
            if let Some(input) = state.inputs.get_mut(&name) {
                input.muted = muted;
            } else if state.special_inputs.values().any(|n| *n == name) {
                state.inputs.insert(name, FakeInput { kind: "pulse_output_capture".into(), settings: json!({}), muted });
            } else {
                return refuse(600, "No source was found by that name.");
            }
            ok(Value::Null)
        }
        "GetSceneList" => ok(json!({
            "currentProgramSceneName": state.program_scene,
            "scenes": state.scenes.iter().enumerate().map(|(i, name)| json!({ "sceneIndex": i, "sceneName": name })).collect::<Vec<_>>(),
        })),
        "CreateScene" => {
            let name = text("sceneName");
            if state.scenes.contains(&name) {
                return refuse(601, "A source already exists by that scene name.");
            }
            state.scenes.push(name);
            ok(json!({ "sceneUuid": "scene-uuid" }))
        }
        "SetCurrentProgramScene" => {
            let name = text("sceneName");
            if !state.scenes.contains(&name) {
                return refuse(600, "No source was found by that name.");
            }
            state.program_scene = Some(name);
            ok(Value::Null)
        }
        "GetInputKindList" => ok(json!({ "inputKinds": state.kinds })),
        "RemoveInput" => match state.inputs.remove(&text("inputName")) {
            Some(_) => ok(Value::Null),
            None => refuse(600, "No source was found by that name."),
        },
        "CreateInput" => {
            let (name, kind) = (text("inputName"), text("inputKind"));
            if state.inputs.contains_key(&name) {
                return refuse(601, "A source already exists by that input name.");
            }
            if !state.kinds.contains(&kind) {
                return refuse(605, "Your specified input kind is not supported by OBS.");
            }
            if !state.scenes.contains(&text("sceneName")) {
                return refuse(600, "No scene was found by that name.");
            }
            let settings = data.get("inputSettings").cloned().unwrap_or_else(|| json!({}));
            state.inputs.insert(name, FakeInput { kind, settings, muted: false });
            ok(json!({ "inputUuid": "input-uuid", "sceneItemId": state.inputs.len() }))
        }
        "GetInputPropertiesListPropertyItems" => {
            if !state.inputs.contains_key(&text("inputName")) {
                return refuse(600, "No source was found by that name.");
            }
            state.list_requests.push(text("propertyName"));
            if text("propertyName") == "screen" {
                // As `xshm_input` lists them: a disabled "select a display" first.
                let mut items = vec![json!({ "itemName": "[Select a display to capture]", "itemValue": -1, "itemEnabled": false })];
                items.extend(state.screens.iter().map(|(name, value)| json!({ "itemName": name, "itemValue": value, "itemEnabled": true })));
                return ok(json!({ "propertyItems": items }));
            }
            // A real OBS crashes here when the list has an item with a null
            // string value: `xcomposite_input` with no window set, and the
            // macOS application and display lists always. Refuse loudly.
            let input = &state.inputs[&text("inputName")];
            let no_window = input.kind == "xcomposite_input" && input.settings["capture_window"].as_str().unwrap_or_default().is_empty();
            if no_window || matches!(text("propertyName").as_str(), "application" | "display_uuid") {
                return refuse(205, "A real OBS would have crashed on this list.");
            }
            let mut items = vec![json!({ "itemName": "Select a window", "itemValue": "", "itemEnabled": false })];
            items.extend(state.windows.iter().map(|(name, value)| json!({ "itemName": name, "itemValue": value, "itemEnabled": true })));
            ok(json!({ "propertyItems": items }))
        }
        "SetInputSettings" => match state.inputs.get_mut(&text("inputName")) {
            Some(input) => {
                if let (Some(old), Some(new)) = (input.settings.as_object_mut(), data["inputSettings"].as_object()) {
                    old.extend(new.clone());
                }
                ok(Value::Null)
            }
            None => refuse(600, "No source was found by that name."),
        },
        "GetVideoSettings" => ok(json!({ "fpsNumerator": 60, "fpsDenominator": 1, "baseWidth": 1920, "baseHeight": 1080, "outputWidth": 1920, "outputHeight": 1080 })),
        "SetSceneItemTransform" => {
            state.transforms.push(data.clone());
            ok(Value::Null)
        }
        // A source OBS cannot draw has no size, and that is all OBS says.
        "GetSceneItemTransform" => {
            let (width, height) = if state.video_has_picture() { (1280.0, 720.0) } else { (0.0, 0.0) };
            ok(json!({ "sceneItemTransform": { "sourceWidth": width, "sourceHeight": height } }))
        }
        "GetSourceScreenshot" => {
            if text("imageFormat") != "bmp" {
                return refuse(400, "The fake OBS only makes BMP screenshots.");
            }
            let size = |name: &str| data[name].as_u64().unwrap_or(64) as u32;
            if !state.still {
                state.shots += 1;
            }
            let level = if state.video_has_picture() { state.level } else { 0 };
            let bmp = crate::obs::picture::test_bmp(size("imageWidth"), size("imageHeight"), level, state.shots * 37);
            use base64::Engine;
            ok(json!({ "imageData": format!("data:image/bmp;base64,{}", base64::engine::general_purpose::STANDARD.encode(bmp)) }))
        }
        "StartStream" => {
            if state.streaming {
                return refuse(500, "Output running.");
            }
            state.starts += 1;
            events.push(("StreamStateChanged".into(), json!({ "outputActive": false, "outputState": "OBS_WEBSOCKET_OUTPUT_STARTING" })));
            if state.stream_fails {
                events.push(("StreamStateChanged".into(), json!({ "outputActive": false, "outputState": "OBS_WEBSOCKET_OUTPUT_STOPPED" })));
            } else {
                state.streaming = true;
                state.bytes_sent = 0;
                events.push(("StreamStateChanged".into(), json!({ "outputActive": true, "outputState": "OBS_WEBSOCKET_OUTPUT_STARTED" })));
            }
            ok(Value::Null)
        }
        "StopStream" => {
            if !state.streaming {
                return refuse(501, "Output not running.");
            }
            state.streaming = false;
            state.stops += 1;
            events.push(("StreamStateChanged".into(), json!({ "outputActive": false, "outputState": "OBS_WEBSOCKET_OUTPUT_STOPPED" })));
            ok(Value::Null)
        }
        "GetStreamStatus" => {
            if state.streaming {
                // About 8 Mbit/s if asked every two seconds.
                state.bytes_sent += 2_000_000;
            }
            ok(json!({
                "outputActive": state.streaming,
                "outputReconnecting": false,
                "outputTimecode": "00:00:10.000",
                "outputDuration": 10_000,
                "outputCongestion": 0.0,
                "outputBytes": state.bytes_sent,
                "outputSkippedFrames": 3,
                "outputTotalFrames": 600,
            }))
        }
        _ => refuse(204, "Your request type is not valid."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_answer_mirrors_the_offer_without_sending_anything() {
        let offer = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=sendonly\r\na=setup:actpass\r\na=ice-ufrag:abcd\r\na=ice-pwd:0123456789012345678901\r\na=fingerprint:sha-256 00:11\r\na=rtpmap:111 opus/48000/2\r\na=candidate:1 1 UDP 1 10.0.0.1 5000 typ host\r\n";
        let answer = sdp_answer(offer);
        assert!(answer.contains("a=recvonly\r\n"));
        assert!(answer.contains("a=setup:passive\r\n"));
        assert!(answer.contains("a=rtpmap:111 opus/48000/2\r\n"));
        assert!(!answer.contains("candidate"));
        assert!(!answer.contains("abcd"));
    }
}
