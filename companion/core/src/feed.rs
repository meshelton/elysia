//! One feed, from "a link was opened" to "live" to "stopped".
//!
//! [`Machine`] is a state machine. It is given [`Input`]s (a link, the
//! person's answers, a clock tick) one at a time and reports a [`Status`]
//! after every change; the window and the command line are both thin shells
//! that pass inputs in and show statuses.
//!
//! ```text
//!   Idle ──link──▶ ConfirmSite ──yes──▶ Working ──▶ Choose ──pick──▶ Live
//!                      │ no               │            │               │
//!                      ▼                  ▼            ▼ stop          ▼ stop, night over,
//!                    Idle              Failed        Ended           Ended  OBS closed
//! ```
//!
//! The site is asked nothing until the person has approved it. Once the
//! code has been traded in, every way out tells the site the feed is over
//! (unless the site said so first) and puts OBS back as it was.

use crate::approvals::{companion_dir, Approvals};
use crate::link::{parse_link, FeedLink};
use crate::obs::capture::Target;
use crate::obs::director::{Director, Health, ObsError};
use crate::obs::files::{self, Selection, StreamSettings};
use crate::obs::install::{self, ObsInstall};
use crate::obs::ws::{ObsClient, WsError};
use crate::obs::{wsconfig, Version};
use crate::site::{CompanionFeed, FeedState, SiteClient, SiteError};
use crate::system::{Os, System};
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::{Duration, Instant};

#[derive(Clone, Debug)]
pub struct Options {
    /// A path to OBS chosen by hand, instead of looking for it.
    pub obs_path: Option<PathBuf>,
    /// How long to wait for a just-started OBS to answer.
    pub obs_start_patience: Duration,
    /// How long to wait for the stream to really be sending.
    pub live_patience: Duration,
    /// How often the site is asked whether the night is still on.
    pub site_poll: Duration,
    /// How long OBS gets to answer one request.
    pub obs_timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            obs_path: None,
            obs_start_patience: Duration::from_secs(60),
            live_patience: Duration::from_secs(30),
            site_poll: Duration::from_secs(5),
            obs_timeout: Duration::from_secs(10),
        }
    }
}

/// What the person or the clock did.
#[derive(Clone, Debug, PartialEq)]
pub enum Input {
    /// A `smashclips://` link was opened.
    Link(String),
    /// The answer to "do you trust this site?".
    Confirm(bool),
    /// Look again for windows.
    Refresh,
    /// Capture this (a `value` from the list) and go live.
    Pick { value: Value, audio: bool },
    /// Stop the feed, or cancel before it started.
    Stop,
    /// Time passed. Sent every couple of seconds.
    Tick,
}

/// Who the feed is for, to show while it is being set up and while live.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedInfo {
    pub label: String,
    pub owner_name: String,
    pub site_host: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Step {
    Claiming,
    FindingObs,
    StartingObs,
    Preparing,
    GoingLive,
    Stopping,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EndReason {
    /// The person pressed Stop.
    Stopped,
    /// The site said the night is over.
    NightOver,
    /// OBS was closed.
    ObsClosed,
    /// The stream stopped by itself.
    StreamLost,
}

/// What to show. Serialized as `{ "phase": "live", … }` for the window.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "phase", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Status {
    Idle,
    ConfirmSite { host: String, origin: String },
    Working { step: Step, feed: Option<FeedInfo> },
    Choose { feed: FeedInfo, targets: Vec<Target>, audio_note: Option<String> },
    Live { feed: FeedInfo, target: String, audio: bool, health: Health },
    Ended { reason: EndReason, message: String },
    Failed { message: String },
}

/// The OBS this feed is using.
struct ObsRun {
    install: ObsInstall,
    /// Set when the companion started OBS itself: its process id, and what
    /// the person had selected before, to put back.
    started: Option<(u32, Selection)>,
}

struct Session {
    site: SiteClient,
    feed: CompanionFeed,
    info: FeedInfo,
    director: Director,
    obs: ObsRun,
    last_site_poll: Instant,
}

enum State {
    Idle,
    Confirming(FeedLink),
    Choosing(Box<Session>, Vec<Target>),
    Live(Box<Session>, String, bool),
}

pub struct Machine {
    sys: Box<dyn System>,
    approvals: Approvals,
    options: Options,
    state: State,
    status: Status,
    listener: Box<dyn FnMut(&Status) + Send>,
}

impl Machine {
    pub fn new(sys: Box<dyn System>, options: Options, listener: impl FnMut(&Status) + Send + 'static) -> Machine {
        let approvals = Approvals::in_dir(&companion_dir(sys.as_ref()));
        Machine { sys, approvals, options, state: State::Idle, status: Status::Idle, listener: Box::new(listener) }
    }

    pub fn status(&self) -> &Status {
        &self.status
    }

    fn show(&mut self, status: Status) {
        self.status = status;
        (self.listener)(&self.status);
    }

    /// Takes one input and answers what to show afterwards.
    pub fn handle(&mut self, input: Input) -> &Status {
        let state = std::mem::replace(&mut self.state, State::Idle);
        self.state = match (state, input) {
            // A link while a feed is being chosen or is live is ignored: one
            // feed at a time, and the person stops it first.
            (State::Idle | State::Confirming(_), Input::Link(text)) => self.on_link(&text),
            (State::Confirming(link), Input::Confirm(true)) => match self.approvals.approve(&link.site) {
                Ok(()) => self.begin(link),
                Err(error) => self.fail(format!("The answer could not be saved: {error}")),
            },
            (State::Confirming(_), Input::Confirm(false) | Input::Stop) => {
                self.show(Status::Idle);
                State::Idle
            }
            (State::Choosing(mut session, targets), Input::Refresh) => match session.director.targets() {
                Ok(targets) => self.choose(session, targets),
                Err(error) => self.lost_obs(session, error, targets),
            },
            (State::Choosing(session, targets), Input::Pick { value, audio }) => match targets.iter().find(|t| t.value == value).cloned() {
                Some(target) => self.go_live(session, target, audio),
                // Not something OBS listed: ignore it.
                None => State::Choosing(session, targets),
            },
            (State::Choosing(session, _) | State::Live(session, _, _), Input::Stop) => self.stop(session),
            (State::Choosing(mut session, targets), Input::Tick) => match self.night_over(&mut session) {
                true => self.end(session, EndReason::NightOver, false),
                false => State::Choosing(session, targets),
            },
            (State::Live(session, target, audio), Input::Tick) => self.watch(session, target, audio),
            (state, _) => state,
        };
        &self.status
    }

    fn fail(&mut self, message: String) -> State {
        self.show(Status::Failed { message });
        State::Idle
    }

    fn on_link(&mut self, text: &str) -> State {
        let link = match parse_link(text) {
            Ok(link) => link,
            Err(error) => return self.fail(error.to_string()),
        };
        if self.approvals.is_approved(&link.site) {
            return self.begin(link);
        }
        self.show(Status::ConfirmSite { host: link.site.host().to_string(), origin: link.site.origin().to_string() });
        State::Confirming(link)
    }

    /// The site is approved: trade the code in, get OBS ready, list windows.
    fn begin(&mut self, link: FeedLink) -> State {
        self.show(Status::Working { step: Step::Claiming, feed: None });
        let site = SiteClient::new(link.site.clone());
        let feed = match site.claim(&link.code) {
            Ok(feed) => feed,
            Err(error) => return self.fail(error.to_string()),
        };
        let info = FeedInfo { label: feed.label.clone(), owner_name: feed.owner_name.clone(), site_host: link.site.host().to_string() };

        let (director, obs) = match self.open_obs(&feed, &info) {
            Ok(opened) => opened,
            Err(message) => {
                // The code is spent and the site thinks a feed is coming.
                let _ = site.end(&feed.feed_token);
                return self.fail(message);
            }
        };
        let mut session = Box::new(Session { site, feed, info, director, obs, last_site_poll: Instant::now() });
        match session.director.targets() {
            Ok(targets) => self.choose(session, targets),
            Err(error) => self.lost_obs(session, error, Vec::new()),
        }
    }

    fn choose(&mut self, session: Box<Session>, targets: Vec<Target>) -> State {
        let audio_note = session.director.plan().audio_note().map(str::to_string);
        self.show(Status::Choose { feed: session.info.clone(), targets: targets.clone(), audio_note });
        State::Choosing(session, targets)
    }

    /// Finds OBS and gets a [`Director`] for it: either by starting OBS on
    /// the companion's own profile, or by using an OBS that is already open
    /// on it from an earlier feed.
    fn open_obs(&mut self, feed: &CompanionFeed, info: &FeedInfo) -> Result<(Director, ObsRun), String> {
        self.show(Status::Working { step: Step::FindingObs, feed: Some(info.clone()) });
        let sys = self.sys.as_ref();
        let os = sys.os();
        let install = install::find_obs(sys, self.options.obs_path.as_deref()).map_err(|missing| missing.to_string())?;
        let dirs = install::obs_dirs(&install.config_dir, install.version);
        let settings = StreamSettings::from_feed(feed);
        // macOS's version decides how sound is captured.
        let macos_major = (os == Os::MacOs).then(|| sys.run("sw_vers", &["-productVersion"])).flatten().and_then(|ran| Version::find_in(&ran.out)).map(|v| v.major);
        let timeout = self.options.obs_timeout;

        if install::obs_is_running(sys) {
            // OBS's settings cannot be changed under a running OBS. It is
            // only usable if its WebSocket server is on and it is ours.
            let already_open = || ObsError::NotOurs.to_string();
            let ws = wsconfig::read(&dirs, install.version).filter(|ws| ws.enabled).ok_or_else(already_open)?;
            let client = ObsClient::connect(ws.port, ws.password.as_deref(), timeout).map_err(|_| already_open())?;
            let director = Director::prepare(client, os, macos_major, &settings).map_err(|e| e.to_string())?;
            return Ok((director, ObsRun { install, started: None }));
        }

        let before = files::selected_before(&dirs);
        let write = |what: &str, result: std::io::Result<()>| result.map_err(|error| format!("OBS's {what} could not be written: {error}"));
        write("profile", files::write_obs_files(&dirs, &settings))?;
        write("settings", files::skip_first_run_wizard(&dirs))?;
        let ws = wsconfig::ensure_enabled(&dirs, install.version).map_err(|error| format!("OBS's WebSocket settings could not be written: {error}"))?;

        self.show(Status::Working { step: Step::StartingObs, feed: Some(info.clone()) });
        let sys = self.sys.as_ref();
        let pid = sys.start(&install::launch_command(os, &install)).map_err(|error| format!("OBS could not be started: {error}"))?;
        let deadline = Instant::now() + self.options.obs_start_patience;
        let client = loop {
            match ObsClient::connect(ws.port, ws.password.as_deref(), timeout) {
                Ok(client) => break client,
                Err(WsError::NotListening(_)) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(500)),
                Err(WsError::NotListening(_)) => {
                    // OBS is left open: it is most likely showing a question.
                    return Err("OBS was started but did not answer. If OBS is showing a question, answer it, close OBS and press the button on the room page again.".into());
                }
                Err(error) => {
                    install::ask_obs_to_quit(sys, &install, Some(pid));
                    return Err(error.to_string());
                }
            }
        };

        self.show(Status::Working { step: Step::Preparing, feed: Some(info.clone()) });
        match Director::prepare(client, os, macos_major, &settings) {
            Ok(director) => Ok((director, ObsRun { install, started: Some((pid, before)) })),
            Err(error) => {
                install::ask_obs_to_quit(self.sys.as_ref(), &install, Some(pid));
                Err(error.to_string())
            }
        }
    }

    fn go_live(&mut self, mut session: Box<Session>, target: Target, audio: bool) -> State {
        self.show(Status::Working { step: Step::GoingLive, feed: Some(session.info.clone()) });
        let started = session.director.capture(&target, audio).and_then(|audio| session.director.start(self.options.live_patience).map(|()| audio));
        match started {
            Ok(audio) => {
                self.show(Status::Live { feed: session.info.clone(), target: target.label.clone(), audio, health: Health { connected: true, ..Health::default() } });
                State::Live(session, target.label, audio)
            }
            Err(error) => {
                let message = error.to_string();
                self.leave(session, true);
                self.fail(message)
            }
        }
    }

    /// One look at a live feed: is OBS still sending, and is the night
    /// still on.
    fn watch(&mut self, mut session: Box<Session>, target: String, audio: bool) -> State {
        let health = match session.director.health() {
            Ok(Some(health)) => health,
            Ok(None) => return self.end(session, EndReason::StreamLost, true),
            Err(_) => return self.end(session, EndReason::ObsClosed, true),
        };
        if self.night_over(&mut session) {
            return self.end(session, EndReason::NightOver, false);
        }
        self.show(Status::Live { feed: session.info.clone(), target: target.clone(), audio, health });
        State::Live(session, target, audio)
    }

    /// Asks the site, when it is time to, whether the night has ended. A
    /// site that cannot be reached is not a reason to stop a stream that is
    /// running; a site that no longer knows the feed is.
    fn night_over(&self, session: &mut Session) -> bool {
        if session.last_site_poll.elapsed() < self.options.site_poll {
            return false;
        }
        session.last_site_poll = Instant::now();
        matches!(session.site.status(&session.feed.feed_token), Ok(FeedState::Ended) | Err(SiteError::Refused))
    }

    fn stop(&mut self, session: Box<Session>) -> State {
        self.show(Status::Working { step: Step::Stopping, feed: Some(session.info.clone()) });
        self.end(session, EndReason::Stopped, true)
    }

    fn end(&mut self, session: Box<Session>, reason: EndReason, tell_site: bool) -> State {
        self.leave(session, tell_site);
        let message = match reason {
            EndReason::Stopped => "The feed is stopped.",
            EndReason::NightOver => "The night is over, so the feed was stopped.",
            EndReason::ObsClosed => "OBS was closed, so the feed has ended.",
            EndReason::StreamLost => "OBS lost its connection to the room, so the feed has ended.",
        };
        self.show(Status::Ended { reason, message: message.into() });
        State::Idle
    }

    fn lost_obs(&mut self, session: Box<Session>, error: ObsError, _targets: Vec<Target>) -> State {
        let message = error.to_string();
        self.leave(session, true);
        self.fail(message)
    }

    /// Every way out of a session comes through here: stop the stream, tell
    /// the site (unless it told us), and give OBS back.
    fn leave(&mut self, mut session: Box<Session>, tell_site: bool) {
        let _ = session.director.stop_stream();
        if tell_site {
            let _ = session.site.end(&session.feed.feed_token);
        }
        if let Some((pid, before)) = &session.obs.started {
            session.director.select_again(before);
            install::ask_obs_to_quit(self.sys.as_ref(), &session.obs.install, Some(*pid));
        }
    }
}

/// A [`Machine`] on its own thread. Send it inputs; it ticks by itself.
/// Dropping the handle stops any feed and ends the thread.
pub struct Handle {
    inputs: mpsc::Sender<Input>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Handle {
    pub fn send(&self, input: Input) {
        let _ = self.inputs.send(input);
    }

    /// Stops any feed and waits until OBS has been given back.
    pub fn finish(mut self) {
        self.close();
    }

    fn close(&mut self) {
        let (closed, _) = mpsc::channel();
        drop(std::mem::replace(&mut self.inputs, closed));
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        self.close();
    }
}

pub fn spawn(mut machine: Machine, tick: Duration) -> Handle {
    let (inputs, received) = mpsc::channel();
    let thread = std::thread::spawn(move || loop {
        match received.recv_timeout(tick) {
            Ok(input) => machine.handle(input),
            Err(mpsc::RecvTimeoutError::Timeout) => machine.handle(Input::Tick),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                machine.handle(Input::Stop);
                break;
            }
        };
    });
    Handle { inputs, thread: Some(thread) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::system::fake::FakeSystem;
    use crate::testkit::{free_port, temp_dir, FakeObs, FakeSite};
    use serde_json::json;
    use std::sync::{Arc, Mutex};

    /// A pretend Linux machine with OBS 33 installed and never started, a
    /// fake site, and a fake OBS that comes up when "started".
    struct World {
        site: FakeSite,
        obs: Arc<Mutex<Option<FakeObs>>>,
        home: PathBuf,
        statuses: Arc<Mutex<Vec<Status>>>,
        ran: Arc<Mutex<Vec<String>>>,
        started: Arc<Mutex<Vec<crate::system::Launch>>>,
        machine: Machine,
    }

    fn fast() -> Options {
        Options { obs_start_patience: Duration::from_secs(5), live_patience: Duration::from_secs(5), site_poll: Duration::ZERO, ..Options::default() }
    }

    fn system(home: &std::path::Path) -> FakeSystem {
        FakeSystem::new(Os::Linux)
            .with_env("HOME", &home.to_string_lossy())
            .with_env("PATH", "/usr/bin")
            .with_env("SMASHCLIPS_COMPANION_DIR", &home.join("companion").to_string_lossy())
            .with_file("/usr/bin/obs")
            .with_file("/usr/lib/obs-plugins/obs-webrtc.so")
            .with_run("/usr/bin/obs --version", true, "OBS Studio - 33.0.3 (linux)\n")
    }

    fn world_with(customize: impl FnOnce(FakeSystem) -> FakeSystem, obs_setup: impl Fn(&FakeObs) + Send + 'static) -> World {
        let home = temp_dir("feed");
        let site = FakeSite::start();
        let obs: Arc<Mutex<Option<FakeObs>>> = Arc::default();
        let (obs_slot, config) = (obs.clone(), home.join(".config/obs-studio"));
        // "Starting OBS" brings up a fake one on the port and password the
        // companion wrote into OBS's WebSocket settings, as the real one would.
        let port = free_port();
        std::fs::create_dir_all(config.join("plugin_config/obs-websocket")).unwrap();
        std::fs::write(config.join("plugin_config/obs-websocket/config.json"), json!({ "server_port": port }).to_string()).unwrap();
        let sys = system(&home).on_start(move |_| {
            let written: Value = serde_json::from_str(&std::fs::read_to_string(config.join("plugin_config/obs-websocket/config.json")).unwrap()).unwrap();
            assert_eq!(written["server_enabled"], true, "the server must be switched on before OBS starts");
            let fake = FakeObs::start_on(port, written["server_password"].as_str());
            obs_setup(&fake);
            *obs_slot.lock().unwrap() = Some(fake);
            Ok(4242)
        });
        let sys = customize(sys);
        let (ran, started) = (sys.ran.clone(), sys.started.clone());
        let statuses: Arc<Mutex<Vec<Status>>> = Arc::default();
        let seen = statuses.clone();
        let machine = Machine::new(Box::new(sys), fast(), move |status| seen.lock().unwrap().push(status.clone()));
        World { site, obs, home, statuses, ran, started, machine }
    }

    fn world() -> World {
        world_with(|sys| sys, |_| {})
    }

    impl World {
        fn approve_site(&self) {
            Approvals::in_dir(&self.home.join("companion")).approve(&self.site.site()).unwrap();
        }

        fn obs(&self) -> crate::testkit::ObsState {
            self.obs.lock().unwrap().as_ref().expect("OBS was started").state()
        }

        fn steps(&self) -> Vec<Step> {
            self.statuses.lock().unwrap().iter().filter_map(|s| if let Status::Working { step, .. } = s { Some(*step) } else { None }).collect()
        }

        fn pick_first(&mut self) -> Status {
            let Status::Choose { targets, .. } = self.machine.status().clone() else { panic!("not choosing: {:?}", self.machine.status()) };
            self.machine.handle(Input::Pick { value: targets[0].value.clone(), audio: true }).clone()
        }
    }

    #[test]
    fn a_new_site_is_asked_about_before_anything_is_sent_to_it() {
        let mut world = world();
        let link = world.site.link();
        let status = world.machine.handle(Input::Link(link)).clone();
        assert_eq!(status, Status::ConfirmSite { host: format!("127.0.0.1:{}", world.site.port()), origin: world.site.site().origin().to_string() });
        assert_eq!(world.site.state().claims, 0);
        assert!(world.started.lock().unwrap().is_empty());

        // "No" forgets the link and still sends nothing.
        assert_eq!(*world.machine.handle(Input::Confirm(false)), Status::Idle);
        assert_eq!(world.site.state().claims, 0);

        // "Yes" goes on, and the next link from that site is not asked about.
        world.machine.handle(Input::Link(world.site.link()));
        let status = world.machine.handle(Input::Confirm(true)).clone();
        assert!(matches!(status, Status::Choose { .. }), "{status:?}");
        assert!(Approvals::in_dir(&world.home.join("companion")).is_approved(&world.site.site()));
    }

    #[test]
    fn from_link_to_live_to_stopped() {
        let mut world = world();
        world.approve_site();
        std::fs::write(world.home.join(".config/obs-studio/user.ini"), "[General]\nFirstRun=true\n\n[Basic]\nProfile=My Stream\nSceneCollection=Friday\n").unwrap();

        let status = world.machine.handle(Input::Link(world.site.link())).clone();
        let Status::Choose { feed, targets, audio_note } = status else { panic!("{status:?}") };
        assert_eq!(feed, FeedInfo { label: "Factorio".into(), owner_name: "Sam".into(), site_host: format!("127.0.0.1:{}", world.site.port()) });
        assert_eq!(targets.iter().map(|t| t.label.as_str()).collect::<Vec<_>>(), ["Factorio", "Terminal"]);
        assert!(audio_note.is_some());
        assert_eq!(world.steps(), [Step::Claiming, Step::FindingObs, Step::StartingObs, Step::Preparing]);

        // OBS was started on our profile, out of the way, and not streaming.
        let launch = world.started.lock().unwrap()[0].clone();
        assert_eq!(launch.program, PathBuf::from("/usr/bin/obs"));
        assert_eq!(launch.args[..5], ["--profile", "Smash Clips", "--collection", "Smash Clips", "--minimize-to-tray"]);
        let profile = world.home.join(".config/obs-studio/basic/profiles/SmashClips");
        let service: Value = serde_json::from_str(&std::fs::read_to_string(profile.join("service.json")).unwrap()).unwrap();
        assert_eq!(service["settings"]["server"], format!("http://127.0.0.1:{}/w", world.site.port()));
        assert_eq!(service["settings"]["bearer_token"], world.site.state().stream_key);
        assert_eq!(world.obs().starts, 0);

        let status = world.pick_first();
        assert!(matches!(&status, Status::Live { target, audio: false, .. } if target == "Factorio"), "{status:?}");
        assert_eq!(world.obs().starts, 1);
        assert!(world.obs().streaming);

        // Ticks report health and ask the site.
        world.machine.handle(Input::Tick);
        std::thread::sleep(Duration::from_millis(30));
        let status = world.machine.handle(Input::Tick).clone();
        let Status::Live { health, .. } = status else { panic!("{status:?}") };
        assert!(health.connected && health.bitrate_kbps > 0);
        assert!(world.site.state().status_checks >= 2);

        // Stop: the stream stops, the site is told, OBS is put back and asked to close.
        let status = world.machine.handle(Input::Stop).clone();
        assert_eq!(status, Status::Ended { reason: EndReason::Stopped, message: "The feed is stopped.".into() });
        let obs = world.obs();
        assert!(!obs.streaming);
        assert_eq!(obs.stops, 1);
        assert_eq!((obs.profile.as_str(), obs.scene_collection.as_str()), ("My Stream", "Friday"));
        assert_eq!(world.site.state().deletes, 1);
        assert!(world.ran.lock().unwrap().contains(&"kill -TERM 4242".to_string()));
    }

    #[test]
    fn the_night_ending_stops_obs_without_calling_delete() {
        let mut world = world();
        world.approve_site();
        world.machine.handle(Input::Link(world.site.link()));
        world.pick_first();
        world.site.end_the_night();
        let status = world.machine.handle(Input::Tick).clone();
        assert!(matches!(status, Status::Ended { reason: EndReason::NightOver, .. }), "{status:?}");
        assert!(!world.obs().streaming);
        assert_eq!(world.site.state().deletes, 0);
        assert!(world.ran.lock().unwrap().contains(&"kill -TERM 4242".to_string()));
        // Afterwards the machine is ready for the next link.
        assert_eq!(*world.machine.handle(Input::Tick), status);
    }

    #[test]
    fn obs_being_closed_ends_the_feed_and_tells_the_site() {
        let mut world = world();
        world.approve_site();
        world.machine.handle(Input::Link(world.site.link()));
        world.pick_first();
        world.obs.lock().unwrap().as_ref().unwrap().quit();
        let status = world.machine.handle(Input::Tick).clone();
        assert!(matches!(status, Status::Ended { reason: EndReason::ObsClosed, .. }), "{status:?}");
        assert_eq!(world.site.state().deletes, 1);
    }

    #[test]
    fn a_stream_that_dies_ends_the_feed_and_tells_the_site() {
        let mut world = world();
        world.approve_site();
        world.machine.handle(Input::Link(world.site.link()));
        world.pick_first();
        world.obs.lock().unwrap().as_ref().unwrap().change(|s| s.streaming = false);
        let status = world.machine.handle(Input::Tick).clone();
        assert!(matches!(status, Status::Ended { reason: EndReason::StreamLost, .. }), "{status:?}");
        assert_eq!(world.site.state().deletes, 1);
    }

    #[test]
    fn a_stream_that_never_starts_fails_and_cleans_up() {
        let mut world = world_with(|sys| sys, |obs| obs.change(|s| s.stream_fails = true));
        world.approve_site();
        world.machine.handle(Input::Link(world.site.link()));
        let status = world.pick_first();
        assert!(matches!(&status, Status::Failed { message } if message.contains("could not start sending")), "{status:?}");
        assert_eq!(world.site.state().deletes, 1);
        assert!(world.ran.lock().unwrap().contains(&"kill -TERM 4242".to_string()));
    }

    #[test]
    fn cancelling_while_choosing_gives_everything_back() {
        let mut world = world();
        world.approve_site();
        world.machine.handle(Input::Link(world.site.link()));
        let status = world.machine.handle(Input::Stop).clone();
        assert!(matches!(status, Status::Ended { reason: EndReason::Stopped, .. }));
        assert_eq!(world.obs().starts, 0);
        assert_eq!(world.site.state().deletes, 1);
    }

    #[test]
    fn picking_something_obs_did_not_list_does_nothing() {
        let mut world = world();
        world.approve_site();
        world.machine.handle(Input::Link(world.site.link()));
        let status = world.machine.handle(Input::Pick { value: json!("1\r\nMy bank\r\nfirefox"), audio: true }).clone();
        assert!(matches!(status, Status::Choose { .. }));
        assert_eq!(world.obs().starts, 0);
    }

    #[test]
    fn refresh_lists_windows_again() {
        let mut world = world();
        world.approve_site();
        world.machine.handle(Input::Link(world.site.link()));
        world.obs.lock().unwrap().as_ref().unwrap().change(|s| s.windows.push(("Celeste".into(), json!("9\r\nCeleste\r\nceleste"))));
        let status = world.machine.handle(Input::Refresh).clone();
        let Status::Choose { targets, .. } = status else { panic!("{status:?}") };
        assert_eq!(targets.len(), 3);
    }

    #[test]
    fn a_used_code_fails_before_obs_is_touched() {
        let mut world = world();
        world.approve_site();
        SiteClient::new(world.site.site()).claim(&world.site.code()).unwrap();
        let status = world.machine.handle(Input::Link(world.site.link())).clone();
        assert!(matches!(&status, Status::Failed { message } if message.contains("did not accept the link")), "{status:?}");
        assert!(world.started.lock().unwrap().is_empty());
        assert!(!world.home.join(".config/obs-studio/basic").exists());
    }

    #[test]
    fn no_obs_is_explained_and_the_site_is_told() {
        let home = temp_dir("feed-no-obs");
        let site = FakeSite::start();
        Approvals::in_dir(&home.join("companion")).approve(&site.site()).unwrap();
        let sys = FakeSystem::new(Os::Linux).with_env("HOME", &home.to_string_lossy()).with_env("PATH", "/usr/bin").with_env("SMASHCLIPS_COMPANION_DIR", &home.join("companion").to_string_lossy());
        let mut machine = Machine::new(Box::new(sys), fast(), |_| {});
        let status = machine.handle(Input::Link(site.link())).clone();
        assert!(matches!(&status, Status::Failed { message } if message.contains("not found") && message.contains("flatpak install")), "{status:?}");
        assert_eq!(site.state().deletes, 1);
    }

    #[test]
    fn an_obs_already_open_on_the_persons_own_scenes_is_left_alone() {
        // OBS is running with its WebSocket server off: nothing to talk to,
        // and its files must not be rewritten under it.
        let mut world = world_with(|sys| sys.with_text("/proc/net/unix", "0000: 00000002 00000000 00000000 0002 01 1 @/com/obsproject 1 33.0.3\n"), |_| {});
        world.approve_site();
        let status = world.machine.handle(Input::Link(world.site.link())).clone();
        assert!(matches!(&status, Status::Failed { message } if message.contains("Close OBS")), "{status:?}");
        assert!(world.started.lock().unwrap().is_empty());
        assert!(!world.home.join(".config/obs-studio/basic").exists());
        assert_eq!(world.site.state().deletes, 1);
    }

    #[test]
    fn an_obs_left_open_on_our_profile_is_used_again_and_not_closed() {
        let home = temp_dir("feed-reuse");
        let site = FakeSite::start();
        Approvals::in_dir(&home.join("companion")).approve(&site.site()).unwrap();
        let obs = FakeObs::start(Some("their password"));
        let config = home.join(".config/obs-studio/plugin_config/obs-websocket");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::write(config.join("config.json"), json!({ "server_enabled": true, "server_port": obs.port(), "auth_required": true, "server_password": "their password", "first_load": false }).to_string()).unwrap();
        let sys = system(&home).with_text("/proc/net/unix", "@/com/obsproject 1 33.0.3\n");
        let (ran, started) = (sys.ran.clone(), sys.started.clone());
        let mut machine = Machine::new(Box::new(sys), fast(), |_| {});

        let status = machine.handle(Input::Link(site.link())).clone();
        let Status::Choose { targets, .. } = status else { panic!("{status:?}") };
        machine.handle(Input::Pick { value: targets[0].value.clone(), audio: false });
        assert!(obs.state().streaming);
        // The new key reached OBS over the WebSocket.
        assert_eq!(obs.state().service.unwrap()["streamServiceSettings"]["bearer_token"], site.state().stream_key);
        machine.handle(Input::Stop);
        assert!(!obs.state().streaming);
        assert!(started.lock().unwrap().is_empty());
        assert!(!ran.lock().unwrap().iter().any(|line| line.contains("kill")));
    }

    #[test]
    fn a_bad_link_is_refused_with_a_reason() {
        let mut world = world();
        let status = world.machine.handle(Input::Link("smashclips://feed?site=http%3A%2F%2Fevil.example.com&code=x".into())).clone();
        assert!(matches!(&status, Status::Failed { message } if message.contains("not secure")), "{status:?}");
        assert_eq!(world.site.state().claims, 0);
    }

    #[test]
    fn a_second_link_while_live_is_ignored() {
        let mut world = world();
        world.approve_site();
        world.machine.handle(Input::Link(world.site.link()));
        world.pick_first();
        let status = world.machine.handle(Input::Link("smashclips://feed?site=https%3A%2F%2Fother.example.com&code=x".into())).clone();
        assert!(matches!(status, Status::Live { .. }));
    }

    #[test]
    fn statuses_serialize_for_the_window() {
        let status = Status::Live {
            feed: FeedInfo { label: "Factorio".into(), owner_name: "Sam".into(), site_host: "clips.example.com".into() },
            target: "Factorio".into(),
            audio: true,
            health: Health { connected: true, reconnecting: false, bitrate_kbps: 7950, dropped_frames: 2, total_frames: 600, seconds: 10 },
        };
        let value = serde_json::to_value(&status).unwrap();
        assert_eq!(value["phase"], "live");
        assert_eq!(value["feed"]["ownerName"], "Sam");
        assert_eq!(value["health"]["bitrateKbps"], 7950);
        assert_eq!(serde_json::to_value(Status::Working { step: Step::StartingObs, feed: None }).unwrap(), json!({ "phase": "working", "step": "startingObs", "feed": null }));
        assert_eq!(serde_json::to_value(Status::ConfirmSite { host: "a".into(), origin: "https://a".into() }).unwrap()["phase"], "confirmSite");
        assert_eq!(serde_json::to_value(Status::Choose { feed: FeedInfo { label: "x".into(), owner_name: "y".into(), site_host: "z".into() }, targets: vec![], audio_note: None }).unwrap()["audioNote"], Value::Null);
    }

    #[test]
    fn the_thread_ticks_by_itself_and_stops_the_feed_when_dropped() {
        let world = world();
        world.approve_site();
        let (site, obs, statuses) = (world.site.clone(), world.obs.clone(), world.statuses.clone());
        let handle = spawn(world.machine, Duration::from_millis(20));
        handle.send(Input::Link(site.link()));
        let wait_for = |what: &dyn Fn(&Status) -> bool| {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !statuses.lock().unwrap().iter().any(what) {
                assert!(Instant::now() < deadline, "never happened: {:?}", statuses.lock().unwrap().last());
                std::thread::sleep(Duration::from_millis(10));
            }
        };
        wait_for(&|s| matches!(s, Status::Choose { .. }));
        handle.send(Input::Pick { value: json!("4194311\r\nFactorio\r\nfactorio"), audio: false });
        wait_for(&|s| matches!(s, Status::Live { health, .. } if health.bitrate_kbps > 0));
        handle.finish();
        assert!(!obs.lock().unwrap().as_ref().unwrap().state().streaming);
        assert_eq!(site.state().deletes, 1);
    }
}
