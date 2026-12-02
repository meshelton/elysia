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
//! (unless the site said so first), puts OBS back as it was, and on Linux
//! puts the game's sound back where it was playing ([`crate::sound`]).

use crate::approvals::{companion_dir, Approvals};
use crate::link::{parse_link, FeedLink};
use crate::obs::capture::{Audio, Target};
use crate::obs::director::{Director, Health, ObsError};
use crate::obs::files::{self, Selection, StreamSettings};
use crate::obs::install::{self, ObsInstall};
use crate::obs::picture::{self, Picture, Rect};
use crate::obs::ws::{ObsClient, WsError};
use crate::obs::{wsconfig, Version};
use crate::site::{CompanionFeed, FeedState, SiteClient, SiteError};
use crate::sound::{self, Game, Router};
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
    /// How long OBS gets to show a picture of the window once it is picked,
    /// before the companion concludes it cannot draw it.
    pub picture_patience: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            obs_path: None,
            obs_start_patience: Duration::from_secs(60),
            live_patience: Duration::from_secs(30),
            site_poll: Duration::from_secs(5),
            obs_timeout: Duration::from_secs(10),
            picture_patience: Duration::from_secs(3),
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
    /// Capture this (a `value` from the list) and go live. `sound_app`
    /// names the application whose sound to send, for when it should not be
    /// worked out from the window (Linux only; see [`Input::SoundApp`]).
    Pick { value: Value, audio: bool, sound_app: Option<String> },
    /// While live on Linux: send this application's sound, a name from the
    /// status's `sound_apps`. For when the game's sound was not found.
    SoundApp(String),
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

/// What OBS is sending of the game's picture, looked at every tick
/// (`crate::obs::picture`).
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Seen {
    /// `None` when this OBS will not say.
    pub state: Option<Picture>,
    /// The picture changed since the look before.
    pub moving: bool,
    /// What the person should know: the feed is black, or it shows a part
    /// of the screen in place of the window.
    pub note: Option<String>,
}

const NO_PICTURE: &str = "OBS is getting no picture from this window, so the feed is black. If the window is minimized, bring it back. If it is not, OBS cannot capture windows with this computer's graphics driver.";
const BLACK_PICTURE: &str = "The picture OBS is sending is black right now.";
const SCREEN_PART: &str = "OBS cannot capture this window by itself on this computer, so the feed shows the part of the screen the window is on. Keep the game in front of other windows.";

/// What to show. Serialized as `{ "phase": "live", … }` for the window.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "phase", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Status {
    Idle,
    ConfirmSite { host: String, origin: String },
    Working { step: Step, feed: Option<FeedInfo> },
    Choose { feed: FeedInfo, targets: Vec<Target>, audio_note: Option<String> },
    /// `audio` is whether the game's sound is being sent right now. When it
    /// was wanted and is not, `audio_note` says why, and `sound_apps` lists
    /// the applications playing sound for the person to pick the game from.
    /// `picture` is what OBS has of the game's picture right now.
    Live { feed: FeedInfo, target: String, audio: bool, audio_note: Option<String>, sound_apps: Vec<String>, picture: Seen, health: Health },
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

/// How the game's sound gets into OBS during one feed.
enum GameSound {
    /// Nothing to look after: OBS records the application itself (Windows,
    /// macOS), or no sound is sent, with the reason if it was wanted.
    Settled { on: bool, note: Option<String> },
    /// Linux: the game plays into a sink of ours, which OBS records.
    Routed(Router),
    /// Linux with the PipeWire plugin: OBS records the application by name,
    /// once the game is playing and its name is known.
    Plugin { game: Game, app: Option<String> },
}

const SOUND_NOT_FOUND: &str = "No sound from this window was found yet, so the feed has picture only for now. If the game is making sound, pick it here.";

struct Session {
    site: SiteClient,
    feed: CompanionFeed,
    info: FeedInfo,
    director: Director,
    obs: ObsRun,
    last_site_poll: Instant,
    /// Why this machine cannot send the game's sound, if it cannot.
    no_sound: Option<String>,
    sound: GameSound,
    /// The X window whose place on the screen is shown, while the feed
    /// shows a part of the screen in place of the window.
    followed: Option<u64>,
    /// The fingerprint of the picture at the last look.
    last_print: Option<u64>,
}

/// Where an X window is and whether it can be seen, from `xwininfo`.
fn window_place(sys: &dyn System, id: u64) -> Option<(Rect, bool)> {
    sys.run("xwininfo", &["-id", &id.to_string()]).filter(|ran| ran.ok).and_then(|ran| picture::parse_xwininfo(&ran.out))
}

impl Session {
    /// One look at the game's sound: whether it is being sent, why not, and
    /// which applications could be picked instead. On Linux this is also
    /// what moves a stream the game has just opened.
    fn tend_sound(&mut self, sys: &dyn System) -> (bool, Option<String>, Vec<String>) {
        match &mut self.sound {
            GameSound::Settled { on, note } => (*on, note.clone(), Vec::new()),
            GameSound::Routed(router) => match router.refresh(sys) {
                heard if heard.streams > 0 => (true, None, Vec::new()),
                heard => (false, Some(SOUND_NOT_FOUND.into()), heard.apps),
            },
            GameSound::Plugin { app: Some(_), .. } => (true, None, Vec::new()),
            GameSound::Plugin { game, app } => {
                let (found, apps) = sound::find(sys, game);
                match found {
                    Some(name) if self.director.sound_from_app(&name).is_ok() => {
                        *app = Some(name);
                        (true, None, Vec::new())
                    }
                    _ => (false, Some(SOUND_NOT_FOUND.into()), apps),
                }
            }
        }
    }

    /// After the capture is pointed at the window: does OBS have a picture
    /// of it? On Linux under X11, when it has none, the capture is swapped
    /// for the part of the screen the window is on. Nothing is swapped for
    /// a window that cannot be seen (a minimized one has no picture on any
    /// machine), nor in a Wayland session, where OBS's screen capture sees
    /// a black screen.
    fn frame_picture(&mut self, sys: &dyn System, target: &Target, patience: Duration) -> Result<(), ObsError> {
        if self.director.await_picture(patience)? {
            return Ok(());
        }
        let wayland = sys.env("WAYLAND_DISPLAY").is_some_and(|name| !name.is_empty()) || sys.env("XDG_SESSION_TYPE").as_deref() == Some("wayland");
        if sys.os() != Os::Linux || wayland || self.director.plan().screen_kind.is_none() {
            return Ok(());
        }
        let Some(id) = picture::x_window_id(&target.value) else { return Ok(()) };
        let Some((place, true)) = window_place(sys, id) else { return Ok(()) };
        if self.director.capture_screen_part(target, place)? {
            self.followed = Some(id);
            self.director.await_picture(patience)?;
        }
        Ok(())
    }

    /// One look at the picture being sent. While a part of the screen is
    /// shown, this is also what moves the cut when the window has moved.
    fn tend_picture(&mut self, sys: &dyn System) -> Seen {
        if let Some((place, _)) = self.followed.and_then(|id| window_place(sys, id)) {
            let _ = self.director.follow_window(place);
        }
        let Ok(Some(look)) = self.director.look() else { return Seen::default() };
        let moving = look.picture == Picture::Showing && self.last_print.is_some_and(|print| print != look.print);
        self.last_print = Some(look.print);
        let note = match look.picture {
            Picture::None => Some(NO_PICTURE),
            Picture::Black => Some(BLACK_PICTURE),
            Picture::Showing if self.director.shows_screen_part() => Some(SCREEN_PART),
            Picture::Showing => None,
        };
        Seen { state: Some(look.picture), moving, note: note.map(str::to_string) }
    }

    /// Points the capture at the window, sets up the game's sound, and
    /// starts the stream.
    fn put_on_air(&mut self, sys: &dyn System, target: &Target, audio: bool, sound_app: Option<String>, patience: Duration, picture_patience: Duration) -> Result<(), ObsError> {
        let own = self.director.capture(target, audio)?;
        self.frame_picture(sys, target, picture_patience)?;
        let linux = matches!(self.director.plan().audio, Audio::GameSink { .. } | Audio::PipewireApp { .. });
        if !linux || !audio {
            self.sound = GameSound::Settled { on: own, note: None };
        } else if let Some(why) = self.no_sound.clone() {
            self.sound = GameSound::Settled { on: false, note: Some(why) };
        } else {
            let game = sound_app.map(Game::App).unwrap_or_else(|| Game::of_window(sys, &target.value));
            if matches!(self.director.plan().audio, Audio::PipewireApp { .. }) {
                self.sound = GameSound::Plugin { game, app: None };
                // If the game is already playing, its sound is there from the first frame.
                self.tend_sound(sys);
            } else {
                match Router::start(sys, game) {
                    Ok(router) => {
                        // Kept before OBS is asked, so that every way out undoes it.
                        self.sound = GameSound::Routed(router);
                        self.director.sound_from_device(&sound::monitor())?;
                    }
                    Err(why) => self.sound = GameSound::Settled { on: false, note: Some(why) },
                }
            }
        }
        self.director.start(patience)
    }

    /// Puts the game's sound back where it was playing.
    fn release_sound(&mut self, sys: &dyn System) {
        if let GameSound::Routed(router) = std::mem::replace(&mut self.sound, GameSound::Settled { on: false, note: None }) {
            router.stop(sys);
        }
    }
}

enum State {
    Idle,
    Confirming(FeedLink),
    Choosing(Box<Session>, Vec<Target>),
    Live(Box<Session>, String),
}

pub struct Machine {
    sys: Box<dyn System>,
    approvals: Approvals,
    options: Options,
    state: State,
    status: Status,
    listener: Box<dyn FnMut(&Status) + Send>,
    recovered: Vec<String>,
}

impl Machine {
    pub fn new(sys: Box<dyn System>, options: Options, listener: impl FnMut(&Status) + Send + 'static) -> Machine {
        let approvals = Approvals::in_dir(&companion_dir(sys.as_ref()));
        // A run that crashed while live left the game on a sound device of
        // ours. Put that right before anything else.
        let recovered = if sys.os() == Os::Linux { sound::clean_up(sys.as_ref()) } else { Vec::new() };
        Machine { sys, approvals, options, state: State::Idle, status: Status::Idle, listener: Box::new(listener), recovered }
    }

    /// What was put right at start-up after a run that crashed, in words.
    /// Empty when there was nothing.
    pub fn recovered(&self) -> &[String] {
        &self.recovered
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
            (State::Choosing(session, targets), Input::Pick { value, audio, sound_app }) => match targets.iter().find(|t| t.value == value).cloned() {
                Some(target) => self.go_live(session, target, audio, sound_app),
                // Not something OBS listed: ignore it.
                None => State::Choosing(session, targets),
            },
            (State::Choosing(session, _) | State::Live(session, _), Input::Stop) => self.stop(session),
            (State::Choosing(mut session, targets), Input::Tick) => match self.night_over(&mut session) {
                true => self.end(session, EndReason::NightOver, false),
                false => State::Choosing(session, targets),
            },
            (State::Live(session, target), Input::Tick) => self.watch(session, target),
            (State::Live(mut session, target), Input::SoundApp(name)) => {
                match &mut session.sound {
                    GameSound::Routed(router) => router.game = Game::App(name),
                    GameSound::Plugin { game, app } => (*game, *app) = (Game::App(name), None),
                    GameSound::Settled { .. } => {}
                }
                self.watch(session, target)
            }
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
        // Whether this machine can get at the game's sound, asked once.
        let no_sound = matches!(director.plan().audio, Audio::GameSink { .. }).then(|| sound::unavailable(self.sys.as_ref())).flatten();
        let sound = GameSound::Settled { on: false, note: None };
        let mut session = Box::new(Session { site, feed, info, director, obs, last_site_poll: Instant::now(), no_sound, sound, followed: None, last_print: None });
        match session.director.targets() {
            Ok(targets) => self.choose(session, targets),
            Err(error) => self.lost_obs(session, error, Vec::new()),
        }
    }

    fn choose(&mut self, session: Box<Session>, targets: Vec<Target>) -> State {
        let audio_note = session.director.plan().audio_note().map(str::to_string).or_else(|| session.no_sound.clone());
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

    fn go_live(&mut self, mut session: Box<Session>, target: Target, audio: bool, sound_app: Option<String>) -> State {
        self.show(Status::Working { step: Step::GoingLive, feed: Some(session.info.clone()) });
        match session.put_on_air(self.sys.as_ref(), &target, audio, sound_app, self.options.live_patience, self.options.picture_patience) {
            Ok(()) => {
                let (audio, audio_note, sound_apps) = session.tend_sound(self.sys.as_ref());
                let picture = session.tend_picture(self.sys.as_ref());
                self.show(Status::Live { feed: session.info.clone(), target: target.label.clone(), audio, audio_note, sound_apps, picture, health: Health { connected: true, ..Health::default() } });
                State::Live(session, target.label)
            }
            Err(error) => {
                let message = error.to_string();
                self.leave(session, true);
                self.fail(message)
            }
        }
    }

    /// One look at a live feed: is OBS still sending, is the night still
    /// on, and has the game opened a new sound stream.
    fn watch(&mut self, mut session: Box<Session>, target: String) -> State {
        let health = match session.director.health() {
            Ok(Some(health)) => health,
            Ok(None) => return self.end(session, EndReason::StreamLost, true),
            Err(_) => return self.end(session, EndReason::ObsClosed, true),
        };
        if self.night_over(&mut session) {
            return self.end(session, EndReason::NightOver, false);
        }
        let (audio, audio_note, sound_apps) = session.tend_sound(self.sys.as_ref());
        let picture = session.tend_picture(self.sys.as_ref());
        self.show(Status::Live { feed: session.info.clone(), target: target.clone(), audio, audio_note, sound_apps, picture, health });
        State::Live(session, target)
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

    /// Every way out of a session comes through here: stop the stream, put
    /// the game's sound back, tell the site (unless it told us), and give
    /// OBS back.
    fn leave(&mut self, mut session: Box<Session>, tell_site: bool) {
        let _ = session.director.stop_stream();
        session.release_sound(self.sys.as_ref());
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
    use crate::obs::capture::AUDIO_INPUT;
    use crate::sound::fake::FakePulse;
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
        Options { obs_start_patience: Duration::from_secs(5), live_patience: Duration::from_secs(5), site_poll: Duration::ZERO, picture_patience: Duration::from_millis(250), ..Options::default() }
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
            self.machine.handle(Input::Pick { value: targets[0].value.clone(), audio: true, sound_app: None }).clone()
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
        // This pretend machine has no `pactl`, which is said before choosing.
        assert!(audio_note.unwrap().contains("pactl"));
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
        assert!(matches!(&status, Status::Live { target, audio: false, audio_note: Some(note), .. } if target == "Factorio" && note.contains("pactl")), "{status:?}");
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
        let status = world.machine.handle(Input::Pick { value: json!("1\r\nMy bank\r\nfirefox"), audio: true, sound_app: None }).clone();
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
        machine.handle(Input::Pick { value: targets[0].value.clone(), audio: false, sound_app: None });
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

    /// The world, with a sound server that has the game (the window
    /// "Factorio", process 500) and a browser playing.
    fn world_with_sound(obs_setup: impl Fn(&FakeObs) + Send + 'static) -> (World, FakePulse, u32, u32) {
        let pulse = FakePulse::new();
        let game = pulse.play("Factorio", "factorio", 500);
        let browser = pulse.play("Firefox", "firefox", 600);
        let on = pulse.clone();
        let world = world_with(move |sys| on.on(sys).with_run("xprop -id 4194311 _NET_WM_PID", true, "_NET_WM_PID(CARDINAL) = 500\n"), obs_setup);
        world.approve_site();
        (world, pulse, game, browser)
    }

    #[test]
    fn on_linux_the_games_sound_goes_out_through_a_sink_of_its_own_and_comes_back() {
        let (mut world, pulse, game, browser) = world_with_sound(|_| {});
        let status = world.machine.handle(Input::Link(world.site.link())).clone();
        assert!(matches!(&status, Status::Choose { audio_note: None, .. }), "{status:?}");
        // Nothing is touched before the person has picked a window.
        assert!(pulse.modules().is_empty());

        let status = world.pick_first();
        assert!(matches!(&status, Status::Live { audio: true, audio_note: None, sound_apps, .. } if sound_apps.is_empty()), "{status:?}");
        assert_eq!(pulse.sink_of(game), sound::SINK);
        assert_eq!(pulse.sink_of(browser), "speakers");
        // OBS records our sink's monitor and nothing else.
        let obs = world.obs();
        assert_eq!(obs.inputs[AUDIO_INPUT].kind, "pulse_output_capture");
        assert_eq!(obs.inputs[AUDIO_INPUT].settings, json!({ "device_id": "smashclips_game.monitor" }));
        assert!(obs.streaming);

        // A new level: the game opens another stream, and the next tick moves it.
        let second = pulse.play("Factorio", "factorio", 500);
        world.machine.handle(Input::Tick);
        assert_eq!(pulse.sink_of(second), sound::SINK);

        world.machine.handle(Input::Stop);
        assert_eq!((pulse.sink_of(game), pulse.sink_of(second), pulse.sink_of(browser)), ("speakers".into(), "speakers".into(), "speakers".into()));
        assert!(pulse.modules().is_empty() && !pulse.has_sink());
    }

    #[test]
    fn sound_can_be_left_out_and_then_nothing_is_routed() {
        let (mut world, pulse, game, _) = world_with_sound(|_| {});
        world.machine.handle(Input::Link(world.site.link()));
        let Status::Choose { targets, .. } = world.machine.status().clone() else { panic!() };
        let status = world.machine.handle(Input::Pick { value: targets[0].value.clone(), audio: false, sound_app: None }).clone();
        assert!(matches!(&status, Status::Live { audio: false, audio_note: None, .. }), "{status:?}");
        assert_eq!(pulse.sink_of(game), "speakers");
        assert!(pulse.modules().is_empty());
        assert!(!world.obs().inputs.contains_key(AUDIO_INPUT));
    }

    #[test]
    fn a_game_that_is_not_found_goes_live_silent_until_the_person_picks_it() {
        let (mut world, pulse, _, browser) = world_with_sound(|_| {});
        // The game's sound comes from a program nothing ties to the window.
        let odd = pulse.play("wine64-preloader", "wine64-preloader", 900);
        pulse.change(|s| s.streams.retain(|stream| stream.index == odd || stream.index == browser));
        world.machine.handle(Input::Link(world.site.link()));
        let status = world.pick_first();
        let Status::Live { audio, audio_note, sound_apps, .. } = status else { panic!("{status:?}") };
        assert!(!audio);
        assert!(audio_note.unwrap().contains("picture only for now"));
        assert_eq!(sound_apps, ["Firefox", "wine64-preloader"]);
        assert_eq!(pulse.sink_of(odd), "speakers");

        let status = world.machine.handle(Input::SoundApp("wine64-preloader".into())).clone();
        assert!(matches!(&status, Status::Live { audio: true, audio_note: None, .. }), "{status:?}");
        assert_eq!(pulse.sink_of(odd), sound::SINK);
        assert_eq!(pulse.sink_of(browser), "speakers");
        world.machine.handle(Input::Stop);
        assert_eq!(pulse.sink_of(odd), "speakers");
    }

    #[test]
    fn the_sound_application_can_be_named_when_picking_the_window() {
        let (mut world, pulse, game, browser) = world_with_sound(|_| {});
        world.machine.handle(Input::Link(world.site.link()));
        let Status::Choose { targets, .. } = world.machine.status().clone() else { panic!() };
        // The second window is a terminal with no sound of its own.
        let status = world.machine.handle(Input::Pick { value: targets[1].value.clone(), audio: true, sound_app: Some("factorio".into()) }).clone();
        assert!(matches!(&status, Status::Live { audio: true, .. }), "{status:?}");
        assert_eq!(pulse.sink_of(game), sound::SINK);
        assert_eq!(pulse.sink_of(browser), "speakers");
    }

    #[test]
    fn every_way_out_puts_the_sound_back() {
        // The stream never starts.
        let (mut world, pulse, game, _) = world_with_sound(|obs| obs.change(|s| s.stream_fails = true));
        world.machine.handle(Input::Link(world.site.link()));
        assert!(matches!(world.pick_first(), Status::Failed { .. }));
        assert_eq!(pulse.sink_of(game), "speakers");
        assert!(pulse.modules().is_empty());

        // OBS is closed while live.
        let (mut world, pulse, game, _) = world_with_sound(|_| {});
        world.machine.handle(Input::Link(world.site.link()));
        world.pick_first();
        assert_eq!(pulse.sink_of(game), sound::SINK);
        world.obs.lock().unwrap().as_ref().unwrap().quit();
        assert!(matches!(world.machine.handle(Input::Tick), Status::Ended { reason: EndReason::ObsClosed, .. }));
        assert_eq!(pulse.sink_of(game), "speakers");
        assert!(pulse.modules().is_empty());

        // The night ends.
        let (mut world, pulse, game, _) = world_with_sound(|_| {});
        world.machine.handle(Input::Link(world.site.link()));
        world.pick_first();
        world.site.end_the_night();
        assert!(matches!(world.machine.handle(Input::Tick), Status::Ended { reason: EndReason::NightOver, .. }));
        assert_eq!(pulse.sink_of(game), "speakers");
        assert!(pulse.modules().is_empty());

        // The companion's window is closed: the thread is dropped while live.
        let (world, pulse, game, _) = world_with_sound(|_| {});
        let (site, statuses) = (world.site.clone(), world.statuses.clone());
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
        handle.send(Input::Pick { value: json!("4194311\r\nFactorio\r\nfactorio"), audio: true, sound_app: None });
        wait_for(&|s| matches!(s, Status::Live { audio: true, .. }));
        assert_eq!(pulse.sink_of(game), sound::SINK);
        drop(handle);
        assert_eq!(pulse.sink_of(game), "speakers");
        assert!(pulse.modules().is_empty());
    }

    #[test]
    fn a_crashed_runs_sound_device_is_removed_when_the_companion_starts() {
        let (world, pulse, game, browser) = world_with_sound(|_| {});
        drop(world);
        // What a crash while live leaves: the sink, the loopback, the game on the sink.
        let home = temp_dir("feed-crash");
        let sys = pulse.on(system(&home));
        std::mem::forget(Router::start(&sys, Game::App("factorio".into())).unwrap());
        assert_eq!(pulse.sink_of(game), sound::SINK);

        let machine = Machine::new(Box::new(pulse.on(system(&home))), fast(), |_| {});
        assert_eq!(machine.recovered().len(), 2, "{:?}", machine.recovered());
        assert_eq!(pulse.sink_of(game), "speakers");
        assert_eq!(pulse.sink_of(browser), "speakers");
        assert!(pulse.modules().is_empty() && !pulse.has_sink());
        // A start with nothing left over says nothing.
        assert!(Machine::new(Box::new(pulse.on(system(&home))), fast(), |_| {}).recovered().is_empty());
    }

    #[test]
    fn with_the_pipewire_plugin_obs_records_the_application_and_nothing_is_moved() {
        let (mut world, pulse, game, _) = world_with_sound(|obs| obs.change(|s| s.kinds.push("pipewire_audio_application_capture".into())));
        // The game is not playing yet when the feed starts.
        pulse.close(game);
        world.machine.handle(Input::Link(world.site.link()));
        let status = world.pick_first();
        assert!(matches!(&status, Status::Live { audio: false, sound_apps, .. } if sound_apps == &["Firefox"]), "{status:?}");
        assert!(!world.obs().inputs.contains_key(AUDIO_INPUT));
        assert!(world.obs().streaming);

        let game = pulse.play_native("Factorio", "factorio.bin", 500);
        let status = world.machine.handle(Input::Tick).clone();
        assert!(matches!(&status, Status::Live { audio: true, audio_note: None, .. }), "{status:?}");
        let obs = world.obs();
        assert_eq!(obs.inputs[AUDIO_INPUT].kind, "pipewire_audio_application_capture");
        assert_eq!(obs.inputs[AUDIO_INPUT].settings["TargetName"], "factorio.bin");
        assert!(obs.inputs.values().all(|input| input.kind != "pulse_output_capture"));
        assert_eq!(pulse.sink_of(game), "speakers");
        assert!(pulse.modules().is_empty());
        world.machine.handle(Input::Stop);
        assert!(!world.ran.lock().unwrap().iter().any(|line| line.contains("load-module") || line.contains("move-sink-input")));
    }

    #[test]
    fn windows_and_macos_never_ask_for_pactl() {
        let home = temp_dir("feed-windows");
        let sys = FakeSystem::new(Os::Windows).with_env("SMASHCLIPS_COMPANION_DIR", &home.to_string_lossy());
        let ran = sys.ran.clone();
        let machine = Machine::new(Box::new(sys), fast(), |_| {});
        assert!(machine.recovered().is_empty());
        assert!(ran.lock().unwrap().is_empty());
    }

    #[test]
    fn statuses_serialize_for_the_window() {
        let status = Status::Live {
            feed: FeedInfo { label: "Factorio".into(), owner_name: "Sam".into(), site_host: "clips.example.com".into() },
            target: "Factorio".into(),
            audio: false,
            audio_note: Some("why".into()),
            sound_apps: vec!["Firefox".into()],
            picture: Seen { state: Some(Picture::Black), moving: false, note: Some("black".into()) },
            health: Health { connected: true, reconnecting: false, bitrate_kbps: 7950, dropped_frames: 2, total_frames: 600, seconds: 10 },
        };
        let value = serde_json::to_value(&status).unwrap();
        assert_eq!(value["phase"], "live");
        assert_eq!(value["audioNote"], "why");
        assert_eq!(value["soundApps"], json!(["Firefox"]));
        assert_eq!(value["picture"], json!({ "state": "black", "moving": false, "note": "black" }));
        assert_eq!(value["feed"]["ownerName"], "Sam");
        assert_eq!(value["health"]["bitrateKbps"], 7950);
        assert_eq!(serde_json::to_value(Status::Working { step: Step::StartingObs, feed: None }).unwrap(), json!({ "phase": "working", "step": "startingObs", "feed": null }));
        assert_eq!(serde_json::to_value(Status::ConfirmSite { host: "a".into(), origin: "https://a".into() }).unwrap()["phase"], "confirmSite");
        assert_eq!(serde_json::to_value(Status::Choose { feed: FeedInfo { label: "x".into(), owner_name: "y".into(), site_host: "z".into() }, targets: vec![], audio_note: None }).unwrap()["audioNote"], Value::Null);
    }

    /// What `xwininfo -id 4194311` prints for a window at this place.
    fn xwininfo(x: i64, y: i64, state: &str) -> String {
        format!("\nxwininfo: Window id: 0x400007 \"Factorio\"\n\n  Absolute upper-left X:  {x}\n  Absolute upper-left Y:  {y}\n  Width: 1280\n  Height: 720\n  Map State: {state}\n")
    }

    fn live_picture(status: &Status) -> Seen {
        let Status::Live { picture, .. } = status else { panic!("not live: {status:?}") };
        picture.clone()
    }

    #[test]
    fn a_feed_obs_can_draw_says_nothing_about_its_picture_and_notices_it_moving() {
        let mut world = world();
        world.approve_site();
        world.machine.handle(Input::Link(world.site.link()));
        let first = live_picture(&world.pick_first());
        assert_eq!(first, Seen { state: Some(Picture::Showing), moving: false, note: None });
        assert_eq!(world.obs().inputs[crate::obs::capture::VIDEO_INPUT].kind, "xcomposite_input");
        assert!(live_picture(&world.machine.handle(Input::Tick).clone()).moving);

        // A picture that stands still is not a fault and is not remarked on.
        world.obs.lock().unwrap().as_ref().unwrap().change(|s| s.still = true);
        world.machine.handle(Input::Tick);
        assert_eq!(live_picture(&world.machine.handle(Input::Tick).clone()), Seen { state: Some(Picture::Showing), moving: false, note: None });

        // A black one is said.
        world.obs.lock().unwrap().as_ref().unwrap().change(|s| s.level = 0);
        let black = live_picture(&world.machine.handle(Input::Tick).clone());
        assert_eq!((black.state, black.note.as_deref()), (Some(Picture::Black), Some(BLACK_PICTURE)));
    }

    #[test]
    fn a_window_obs_cannot_draw_goes_out_as_the_part_of_the_screen_it_is_on() {
        let place = Arc::new(Mutex::new(xwininfo(320, 180, "IsViewable")));
        let answers = place.clone();
        let mut world = world_with(
            move |sys| sys.on_run(move |line| (line == "xwininfo -id 4194311").then(|| crate::system::Ran { ok: true, out: answers.lock().unwrap().clone() })),
            |obs| obs.change(|s| s.pictureless = vec!["xcomposite_input".into()]),
        );
        world.approve_site();
        world.machine.handle(Input::Link(world.site.link()));
        let seen = live_picture(&world.pick_first());
        assert_eq!((seen.state, seen.note.as_deref()), (Some(Picture::Showing), Some(SCREEN_PART)));
        let obs = world.obs();
        assert_eq!(obs.inputs[crate::obs::capture::VIDEO_INPUT].kind, "xshm_input_v2");
        let crop = |obs: &crate::testkit::ObsState| {
            let t = &obs.transforms.last().unwrap()["sceneItemTransform"];
            (t["cropLeft"].as_i64().unwrap(), t["cropTop"].as_i64().unwrap(), t["cropRight"].as_i64().unwrap(), t["cropBottom"].as_i64().unwrap())
        };
        assert_eq!(crop(&obs), (320, 180, 320, 180));
        assert!(obs.streaming);

        // The person drags the window: the next tick moves the cut.
        *place.lock().unwrap() = xwininfo(0, 0, "IsViewable");
        world.machine.handle(Input::Tick);
        assert_eq!(crop(&world.obs()), (0, 0, 640, 360));
    }

    #[test]
    fn a_feed_with_no_picture_goes_live_and_says_so() {
        // No `xwininfo` on this machine: the window's place is not known.
        let mut world = world_with(|sys| sys, |obs| obs.change(|s| s.pictureless = vec!["xcomposite_input".into()]));
        world.approve_site();
        world.machine.handle(Input::Link(world.site.link()));
        let seen = live_picture(&world.pick_first());
        assert_eq!((seen.state, seen.moving, seen.note.as_deref()), (Some(Picture::None), false, Some(NO_PICTURE)));
        assert_eq!(world.obs().inputs[crate::obs::capture::VIDEO_INPUT].kind, "xcomposite_input");
        assert!(world.obs().streaming);

        // The picture arrives (the window is brought back): the note goes.
        world.obs.lock().unwrap().as_ref().unwrap().change(|s| s.pictureless.clear());
        assert_eq!(live_picture(&world.machine.handle(Input::Tick).clone()).note, None);
    }

    #[test]
    fn nothing_is_swapped_for_a_minimized_window_or_in_a_wayland_session() {
        for (state, wayland) in [("IsUnMapped", false), ("IsViewable", true)] {
            let mut world = world_with(
                move |sys| {
                    let sys = sys.with_run("xwininfo -id 4194311", true, &xwininfo(320, 180, state));
                    if wayland { sys.with_env("WAYLAND_DISPLAY", "wayland-1") } else { sys }
                },
                |obs| obs.change(|s| s.pictureless = vec!["xcomposite_input".into()]),
            );
            world.approve_site();
            world.machine.handle(Input::Link(world.site.link()));
            let seen = live_picture(&world.pick_first());
            assert_eq!(seen.state, Some(Picture::None), "{state} {wayland}");
            assert_eq!(world.obs().inputs[crate::obs::capture::VIDEO_INPUT].kind, "xcomposite_input");
        }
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
        handle.send(Input::Pick { value: json!("4194311\r\nFactorio\r\nfactorio"), audio: false, sound_app: None });
        wait_for(&|s| matches!(s, Status::Live { health, .. } if health.bitrate_kbps > 0));
        handle.finish();
        assert!(!obs.lock().unwrap().as_ref().unwrap().state().streaming);
        assert_eq!(site.state().deletes, 1);
    }
}
