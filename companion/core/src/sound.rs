//! The game's sound on Linux, and only the game's.
//!
//! OBS 33 on Linux cannot capture one application's sound by itself. So the
//! companion makes a sound device of its own, puts the game on it, and OBS
//! records that device:
//!
//! ```text
//!   game ──▶ smashclips_game (a null sink) ──▶ its monitor ──▶ OBS
//!                                                  │
//!                                                  └─▶ loopback ──▶ the person's speakers
//!   everything else (the browser with the room in it) ──▶ the person's speakers
//! ```
//!
//! All of it is done with `pactl`, which talks to PulseAudio and to
//! PipeWire's PulseAudio server alike. Nothing is written to disk: the sink
//! and the loopback are modules loaded into the running sound server, and
//! they are unloaded when the feed ends. If the companion dies first they
//! stay (the person still hears the game, through the loopback), and the next
//! start finds them by name and removes them ([`clean_up`]).
//!
//! Two rules: the default sink's monitor is never recorded, and a stream
//! that is not the game's is never moved. Anything else found on the game's
//! sink is sent back to the speakers.
//!
//! Where the facts come from: `pactl` 17.0 (`man pactl`, and its output
//! against PipeWire 1.6.12 with pipewire-pulse and WirePlumber 0.5.19 in
//! `docker/`), the PulseAudio module documentation for `module-null-sink`
//! and `module-loopback`, and for the plugin route the source of
//! obs-pipewire-audio-capture 1.2.2.

use crate::system::System;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;

/// The sink the game plays into while a feed is live. Leftovers of a run
/// that crashed are recognised by this name.
pub const SINK: &str = "smashclips_game";

/// What OBS records: everything played into [`SINK`]. PulseAudio names a
/// sink's monitor source `<sink>.monitor`.
pub fn monitor() -> String {
    format!("{SINK}.monitor")
}

/// How far the loopback to the speakers may lag, in milliseconds. The
/// module's default is 200, which is an audible delay in a game.
const LOOPBACK_LATENCY_MS: u32 = 20;

/// One application playing sound (a "sink input").
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Stream {
    pub index: u32,
    /// The index of the sink it plays into.
    pub sink: u32,
    /// Set for streams the sound server makes itself, such as a loopback's
    /// output. Those are never an application's.
    pub owner_module: Option<u32>,
    /// Process ids it may belong to, the stream's own claim first.
    pub pids: Vec<u32>,
    pub binary: Option<String>,
    pub app: Option<String>,
}

impl Stream {
    /// What to call it when the person has to choose.
    pub fn label(&self) -> Option<&str> {
        self.app.as_deref().or(self.binary.as_deref()).filter(|label| !label.trim().is_empty())
    }
}

/// How to tell which streams are the game's.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Game {
    /// The window being captured: by its process (and the processes it
    /// started), or else by its class or title.
    Window { pid: Option<u32>, class: String, title: String },
    /// An application the person picked from the list of those playing.
    App(String),
}

fn same(a: &str, b: Option<&str>) -> bool {
    !a.trim().is_empty() && b.is_some_and(|b| a.trim().eq_ignore_ascii_case(b.trim()))
}

impl Game {
    /// What is known about a window OBS listed. `xcomposite_input` values
    /// are `id\r\nname\r\nclass` with the X11 window id in decimal
    /// (`plugins/linux-capture/xcomposite-input.c`); the process comes from
    /// the window's `_NET_WM_PID`, read with `xprop` where that is installed.
    /// Anything else (the Wayland portal's dialog) tells us nothing, and the
    /// person picks the application instead.
    pub fn of_window(sys: &dyn System, value: &Value) -> Game {
        let mut parts = value.as_str().unwrap_or_default().split("\r\n");
        let id = parts.next().and_then(|id| id.parse::<u64>().ok()).filter(|id| *id != 0);
        let title = parts.next().unwrap_or_default().to_string();
        let class = parts.next().unwrap_or_default().to_string();
        // Prints `_NET_WM_PID(CARDINAL) = 40`.
        let pid = id
            .and_then(|id| sys.run("xprop", &["-id", &id.to_string(), "_NET_WM_PID"]))
            .filter(|ran| ran.ok)
            .and_then(|ran| ran.out.rsplit_once("= ").and_then(|(_, pid)| pid.trim().parse().ok()));
        Game::Window { pid, class, title }
    }

    /// Whether a stream is this game's. `parent` answers a process's parent.
    fn is(&self, stream: &Stream, parent: &dyn Fn(u32) -> Option<u32>) -> bool {
        if stream.owner_module.is_some() {
            return false;
        }
        match self {
            Game::App(name) => same(name, stream.app.as_deref()) || same(name, stream.binary.as_deref()),
            Game::Window { pid, class, title } => {
                let by_process = pid.is_some_and(|window| stream.pids.iter().any(|&pid| descends_from(pid, window, parent)));
                by_process || same(class, stream.binary.as_deref()) || same(class, stream.app.as_deref()) || same(title, stream.app.as_deref())
            }
        }
    }
}

/// Whether `pid` is `ancestor` or was started by it, however indirectly: a
/// game's window often belongs to a launcher and its sound to a child.
fn descends_from(mut pid: u32, ancestor: u32, parent: &dyn Fn(u32) -> Option<u32>) -> bool {
    for _ in 0..32 {
        if pid == ancestor {
            return true;
        }
        match parent(pid) {
            Some(next) if next > 1 => pid = next,
            _ => return false,
        }
    }
    false
}

/// A process's parent, from `/proc/<pid>/stat`: `pid (name) state ppid …`.
/// The name may itself contain spaces and brackets, so count from the last `)`.
fn parent_of(sys: &dyn System, pid: u32) -> Option<u32> {
    let stat = sys.read_text(&PathBuf::from(format!("/proc/{pid}/stat")))?;
    stat.rsplit_once(')')?.1.split_whitespace().nth(1)?.parse().ok()
}

fn pactl(sys: &dyn System, args: &[&str]) -> Option<String> {
    sys.run("pactl", args).filter(|ran| ran.ok).map(|ran| ran.out)
}

/// Why the game's sound cannot be routed here, if it cannot.
pub fn unavailable(sys: &dyn System) -> Option<String> {
    match sys.run("pactl", &["info"]) {
        None => Some("The game's sound needs the `pactl` command, which was not found (it comes with `libpulse` or `pulseaudio-utils`), so the feed has picture only.".into()),
        Some(ran) if !ran.ok => Some("No PulseAudio or PipeWire sound server answered, so the feed has picture only.".into()),
        Some(_) => None,
    }
}

// --------------------------------------------------------------- reading

/// One entry of `pactl list …`: its index, what it says about itself, and
/// its properties.
struct Entry {
    index: u32,
    owner_module: Option<u32>,
    client: Option<u32>,
    sink: Option<u32>,
    properties: HashMap<String, String>,
}

/// A number that pactl's JSON gives as a number or as text (`"client": "53"`).
fn number(value: &Value) -> Option<u32> {
    value.as_u64().map(|n| n as u32).or_else(|| value.as_str()?.trim().parse().ok())
}

/// `pactl -f json list sink-inputs` or `… clients` (pactl 16 and newer).
fn entries_from_json(text: &str) -> Option<Vec<Entry>> {
    let list: Value = serde_json::from_str(text).ok()?;
    let entries = list.as_array()?.iter().filter_map(|item| {
        let properties = item["properties"].as_object().into_iter().flatten().filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_string()))).collect();
        Some(Entry { index: number(&item["index"])?, owner_module: number(&item["owner_module"]), client: number(&item["client"]), sink: number(&item["sink"]), properties })
    });
    Some(entries.collect())
}

/// The same from `pactl list …` as text, for a pactl too old for JSON:
///
/// ```text
/// Sink Input #54
///     Driver: PipeWire
///     Owner Module: n/a
///     Client: 53
///     Sink: 42
///     …
///     Properties:
///         application.name = "Room voices"
/// ```
///
/// The real thing is indented with tabs. The words are translated on a
/// machine set to another language, so nothing is read by its label: an
/// entry starts at an unindented line ending in `#number`, the driver, owner
/// module, client and sink are the first four lines in that order (a client
/// has only the first two), and property lines are `key = "value"`.
fn entries_from_text(text: &str, with_sink: bool) -> Vec<Entry> {
    let mut entries: Vec<Entry> = Vec::new();
    let mut line_in_entry = 0;
    for line in text.lines() {
        if !line.starts_with(char::is_whitespace) {
            if let Some(index) = line.rsplit_once('#').and_then(|(_, index)| index.trim().parse().ok()) {
                entries.push(Entry { index, owner_module: None, client: None, sink: None, properties: HashMap::new() });
                line_in_entry = 0;
            }
            continue;
        }
        let Some(entry) = entries.last_mut() else { continue };
        line_in_entry += 1;
        let line = line.trim();
        if let Some((key, value)) = line.split_once(" = \"") {
            let value = value.strip_suffix('"').unwrap_or(value).replace("\\\"", "\"");
            entry.properties.insert(key.to_string(), value);
        } else if let Some(value) = line.rsplit_once(": ").and_then(|(_, value)| value.trim().parse().ok()) {
            match line_in_entry {
                2 => entry.owner_module = Some(value),
                3 if with_sink => entry.client = Some(value),
                4 if with_sink => entry.sink = Some(value),
                _ => {}
            }
        }
    }
    entries
}

fn entries(sys: &dyn System, what: &str) -> Option<Vec<Entry>> {
    if let Some(found) = pactl(sys, &["-f", "json", "list", what]).and_then(|text| entries_from_json(&text)) {
        return Some(found);
    }
    Some(entries_from_text(&pactl(sys, &["list", what])?, what == "sink-inputs"))
}

/// Everything playing sound right now. `None` when the sound server did not
/// answer.
///
/// A stream does not always say which process it belongs to: one made
/// through PipeWire's own interface (SDL games do that) carries only a
/// name, and the process id is on its client. So clients are read too. For
/// those, `pipewire.sec.pid` is the id as the sound server saw it, which is
/// the right one even when the application runs in a sandbox with process
/// ids of its own.
pub fn streams(sys: &dyn System) -> Option<Vec<Stream>> {
    let inputs = entries(sys, "sink-inputs")?;
    let clients: HashMap<u32, Entry> = entries(sys, "clients").unwrap_or_default().into_iter().map(|client| (client.index, client)).collect();
    let streams = inputs.into_iter().filter_map(|input| {
        let client = input.client.and_then(|index| clients.get(&index));
        let find = |key: &str| input.properties.get(key).or_else(|| client?.properties.get(key)).cloned();
        let mut pids: Vec<u32> = Vec::new();
        let claimed = [input.properties.get("application.process.id"), client.and_then(|c| c.properties.get("application.process.id")), client.and_then(|c| c.properties.get("pipewire.sec.pid"))];
        for pid in claimed.into_iter().flatten().filter_map(|pid| pid.parse().ok()) {
            if !pids.contains(&pid) {
                pids.push(pid);
            }
        }
        Some(Stream { index: input.index, sink: input.sink?, owner_module: input.owner_module, pids, binary: find("application.process.binary"), app: find("application.name") })
    });
    Some(streams.collect())
}

/// The applications playing sound, by name, for the person to choose from.
pub fn apps(streams: &[Stream]) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for label in streams.iter().filter(|stream| stream.owner_module.is_none()).filter_map(Stream::label) {
        if !names.iter().any(|name| name.eq_ignore_ascii_case(label)) {
            names.push(label.to_string());
        }
    }
    names
}

/// Sinks as `(index, name)`, from `pactl list short sinks`
/// (`index<tab>name<tab>driver<tab>format<tab>state`).
fn sinks(sys: &dyn System) -> Vec<(u32, String)> {
    let text = pactl(sys, &["list", "short", "sinks"]).unwrap_or_default();
    text.lines().filter_map(|line| line.split_once('\t')).filter_map(|(index, rest)| Some((index.trim().parse().ok()?, rest.split('\t').next()?.to_string()))).collect()
}

/// The sink the person listens on. `get-default-sink` is in pactl 15 and
/// newer; before that `pactl info` has the name on a line whose label is
/// translated, so the line is found by its value being a sink's name.
fn default_sink(sys: &dyn System, sinks: &[(u32, String)]) -> Option<String> {
    if let Some(name) = pactl(sys, &["get-default-sink"]).map(|out| out.trim().to_string()).filter(|name| !name.is_empty()) {
        return Some(name);
    }
    let info = pactl(sys, &["info"])?;
    info.lines().filter_map(|line| line.split_once(": ")).map(|(_, value)| value.trim()).find(|value| sinks.iter().any(|(_, name)| name == value)).map(str::to_string)
}

/// Modules of ours that are loaded, the loopback before the sink, from
/// `pactl list short modules` (`index<tab>name<tab>arguments`).
fn our_modules(sys: &dyn System) -> Vec<u32> {
    let text = pactl(sys, &["list", "short", "modules"]).unwrap_or_default();
    let (sink_argument, loopback_argument) = (format!("sink_name={SINK}"), format!("source={}", monitor()));
    let mut found: Vec<(bool, u32)> = Vec::new();
    for line in text.lines() {
        let mut fields = line.split('\t');
        let (Some(index), Some(name), arguments) = (fields.next().and_then(|i| i.trim().parse().ok()), fields.next(), fields.next().unwrap_or_default()) else { continue };
        let has = |argument: &str| arguments.split_whitespace().any(|word| word == argument);
        match name {
            "module-loopback" if has(&loopback_argument) => found.push((false, index)),
            "module-null-sink" if has(&sink_argument) => found.push((true, index)),
            _ => {}
        }
    }
    found.sort();
    found.into_iter().map(|(_, index)| index).collect()
}

fn move_stream(sys: &dyn System, stream: u32, sink: &str) -> bool {
    pactl(sys, &["move-sink-input", &stream.to_string(), sink]).is_some()
}

/// Sends every application on the game's sink back: to the sink it came
/// from if that is known and still there, or else to `home`. Answers how
/// many were moved.
fn put_back(sys: &dyn System, came_from: &BTreeMap<u32, String>, home: Option<&str>) -> usize {
    let sinks = sinks(sys);
    let Some(ours) = sinks.iter().find(|(_, name)| name == SINK).map(|(index, _)| *index) else { return 0 };
    let on_ours = streams(sys).unwrap_or_default().into_iter().filter(|stream| stream.sink == ours && stream.owner_module.is_none());
    let mut moved = 0;
    for stream in on_ours {
        let back = came_from.get(&stream.index).map(String::as_str).filter(|name| sinks.iter().any(|(_, sink)| sink == name)).or(home);
        if back.is_some_and(|back| move_stream(sys, stream.index, back)) {
            moved += 1;
        }
    }
    moved
}

/// Removes what a run that crashed left behind: applications still on the
/// game's sink go back to the speakers, then the loopback and the sink are
/// unloaded. Answers what was done, in words, and nothing when there was
/// nothing to do (in which case the sound server was asked one question).
pub fn clean_up(sys: &dyn System) -> Vec<String> {
    let modules = our_modules(sys);
    if modules.is_empty() {
        return Vec::new();
    }
    let sinks = sinks(sys);
    // Moving a stream to the default sink also tells the sound server to
    // let it follow the default again (PulseAudio 13 and newer, and
    // pipewire-pulse, treat that move as "no preference").
    let home = default_sink(sys, &sinks).filter(|name| name != SINK).or_else(|| sinks.iter().map(|(_, name)| name.clone()).find(|name| name != SINK));
    let moved = put_back(sys, &BTreeMap::new(), home.as_deref());
    let mut done = Vec::new();
    if moved > 0 {
        done.push(format!("{moved} application(s) were still playing into the last feed's sound device and are back on {}", home.as_deref().unwrap_or("your speakers")));
    }
    let unloaded = modules.iter().filter(|module| pactl(sys, &["unload-module", &module.to_string()]).is_some()).count();
    done.push(format!("removed the last feed's sound device ({unloaded} of {} module(s) unloaded)", modules.len()));
    done
}

// --------------------------------------------------------------- routing

/// What is being sent after a look at the sound server.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Heard {
    /// How many of the game's streams are on the game's sink.
    pub streams: usize,
    /// Every application playing sound, for when the game was not found.
    pub apps: Vec<String>,
}

/// One feed's sound routing, from [`Router::start`] to [`Router::stop`].
#[derive(Debug)]
pub struct Router {
    pub game: Game,
    /// The sink the person listens on: where the loopback plays, and where
    /// a stream goes when its own sink is gone.
    home: String,
    /// The modules this feed loaded, in order. Exactly these are unloaded.
    modules: Vec<u32>,
    /// Stream index to the name of the sink it was moved away from.
    came_from: BTreeMap<u32, String>,
}

impl Router {
    /// Makes the game's sink and the loopback to the speakers, and moves the
    /// game's streams over. On any failure everything is undone.
    pub fn start(sys: &dyn System, game: Game) -> Result<Router, String> {
        if let Some(why) = unavailable(sys) {
            return Err(why);
        }
        clean_up(sys);
        let home = default_sink(sys, &sinks(sys)).filter(|name| name != SINK).ok_or("Your sound output could not be found, so the feed has picture only.")?;
        let load = |arguments: &[&str]| -> Option<u32> { pactl(sys, &[&["load-module"], arguments].concat())?.trim().parse().ok() };

        // No spaces in the description: the two servers quote differently.
        let Some(sink) = load(&["module-null-sink", &format!("sink_name={SINK}"), "sink_properties=device.description=Smash-Clips-game-sound"]) else {
            return Err("The sound server would not make a sound device for the game, so the feed has picture only.".into());
        };
        let mut router = Router { game, home, modules: vec![sink], came_from: BTreeMap::new() };
        // PulseAudio's module-switch-on-connect makes a sink that appears
        // the default one, and everything would follow it. Undo that: the
        // person keeps listening where they were.
        if default_sink(sys, &[]).is_some_and(|now| now != router.home) {
            pactl(sys, &["set-default-sink", &router.home]);
        }
        match load(&["module-loopback", &format!("source={}", monitor()), &format!("sink={}", router.home), &format!("latency_msec={LOOPBACK_LATENCY_MS}")]) {
            Some(loopback) => router.modules.push(loopback),
            None => {
                router.stop(sys);
                return Err("The sound server would not play the game back to you while it is sent, so the feed has picture only.".into());
            }
        }
        router.refresh(sys);
        Ok(router)
    }

    /// One look while live: streams the game has opened since are moved
    /// over, and anything on the game's sink that is not the game's is sent
    /// back.
    pub fn refresh(&mut self, sys: &dyn System) -> Heard {
        let Some(streams) = streams(sys) else { return Heard::default() };
        let sinks = sinks(sys);
        let ours = sinks.iter().find(|(_, name)| name == SINK).map(|(index, _)| *index);
        let parent = |pid: u32| parent_of(sys, pid);
        let mut on_air = 0;
        for stream in streams.iter().filter(|stream| stream.owner_module.is_none()) {
            let here = Some(stream.sink) == ours;
            if self.game.is(stream, &parent) {
                if !here {
                    if !move_stream(sys, stream.index, SINK) {
                        continue;
                    }
                    if let Some((_, name)) = sinks.iter().find(|(index, _)| *index == stream.sink) {
                        self.came_from.insert(stream.index, name.clone());
                    }
                }
                on_air += 1;
            } else if here {
                let back = self.came_from.remove(&stream.index).filter(|name| sinks.iter().any(|(_, sink)| sink == name)).unwrap_or_else(|| self.home.clone());
                move_stream(sys, stream.index, &back);
            }
        }
        self.came_from.retain(|index, _| streams.iter().any(|stream| stream.index == *index));
        Heard { streams: on_air, apps: apps(&streams) }
    }

    /// Puts every stream back where it was and unloads what this feed loaded.
    pub fn stop(self, sys: &dyn System) {
        put_back(sys, &self.came_from, Some(&self.home));
        for module in self.modules.iter().rev() {
            pactl(sys, &["unload-module", &module.to_string()]);
        }
    }
}

/// For the plugin route, where nothing is moved: the name to give the
/// plugin for this game, if the game is playing, and who else is. The
/// plugin takes a program's or an application's name. Without `pactl` to
/// look with, the window's class is the best guess there is: for most
/// programs it is the program's name.
pub fn find(sys: &dyn System, game: &Game) -> (Option<String>, Vec<String>) {
    let streams = match (game, streams(sys)) {
        (Game::App(name), _) => return (Some(name.clone()), Vec::new()),
        (_, Some(streams)) => streams,
        (Game::Window { class, .. }, None) => return (Some(class.clone()).filter(|class| !class.trim().is_empty()), Vec::new()),
    };
    let parent = |pid: u32| parent_of(sys, pid);
    let name = streams.iter().filter(|stream| game.is(stream, &parent)).find_map(|stream| stream.binary.clone().or_else(|| stream.app.clone()));
    (name, apps(&streams))
}

#[cfg(test)]
pub mod fake {
    //! A pretend sound server behind `pactl`, for [`FakeSystem::on_run`].
    //! It answers in the shapes the real pactl 17 printed in `docker/`.

    use super::*;
    use crate::system::fake::FakeSystem;
    use crate::system::Ran;
    use serde_json::json;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Debug, Default)]
    pub struct App {
        pub index: u32,
        pub sink: String,
        pub owner_module: Option<u32>,
        /// On the stream itself, as PulseAudio clients have them.
        pub properties: Vec<(String, String)>,
        /// On the client only, as PipeWire's own clients have them.
        pub client_properties: Vec<(String, String)>,
    }

    #[derive(Clone, Debug, Default)]
    pub struct PulseState {
        pub sinks: Vec<String>,
        pub default: String,
        /// `(index, name, arguments)`.
        pub modules: Vec<(u32, String, String)>,
        pub streams: Vec<App>,
        /// A pactl from before version 16: no `-f json`.
        pub no_json: bool,
        /// A pactl from before version 15: no `get-default-sink`.
        pub no_get_default: bool,
        /// PulseAudio's module-switch-on-connect: a new sink becomes the
        /// default and everything moves to it.
        pub switch_on_connect: bool,
        pub loopback_fails: bool,
        next: u32,
    }

    #[derive(Clone, Default)]
    pub struct FakePulse(pub Arc<Mutex<PulseState>>);

    fn props(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    impl FakePulse {
        /// Speakers, and nothing playing.
        pub fn new() -> FakePulse {
            FakePulse(Arc::new(Mutex::new(PulseState { sinks: vec!["speakers".into()], default: "speakers".into(), next: 100, ..PulseState::default() })))
        }

        pub fn change<T>(&self, f: impl FnOnce(&mut PulseState) -> T) -> T {
            f(&mut self.0.lock().unwrap())
        }

        /// An application that talks to PulseAudio: the process is on the stream.
        pub fn play(&self, name: &str, binary: &str, pid: u32) -> u32 {
            self.add(App { properties: props(&[("application.name", name), ("application.process.binary", binary), ("application.process.id", &pid.to_string())]), ..App::default() })
        }

        /// An application that talks to PipeWire itself, as SDL does: the
        /// stream has a name, and the process is on its client only.
        pub fn play_native(&self, name: &str, binary: &str, pid: u32) -> u32 {
            let pid = pid.to_string();
            self.add(App {
                properties: props(&[("application.name", name), ("media.role", "game")]),
                client_properties: props(&[("application.name", name), ("application.process.binary", binary), ("application.process.id", &pid), ("pipewire.sec.pid", &pid)]),
                ..App::default()
            })
        }

        fn add(&self, mut app: App) -> u32 {
            self.change(|state| {
                state.next += 1;
                app.index = state.next;
                if app.sink.is_empty() {
                    app.sink = state.default.clone();
                }
                state.streams.push(app);
                state.next
            })
        }

        pub fn close(&self, index: u32) {
            self.change(|state| state.streams.retain(|stream| stream.index != index));
        }

        /// The sink a stream is on.
        pub fn sink_of(&self, index: u32) -> String {
            self.change(|state| state.streams.iter().find(|stream| stream.index == index).expect("the stream").sink.clone())
        }

        /// The names of the modules a feed loads that are loaded now.
        pub fn modules(&self) -> Vec<String> {
            self.change(|state| state.modules.iter().map(|(_, name, _)| name.clone()).collect())
        }

        pub fn has_sink(&self) -> bool {
            self.change(|state| state.sinks.iter().any(|sink| sink == SINK))
        }

        /// A system that has this sound server, and `pactl` to reach it.
        pub fn on(&self, sys: FakeSystem) -> FakeSystem {
            let pulse = self.clone();
            sys.on_run(move |line| pulse.answer(line))
        }

        fn answer(&self, line: &str) -> Option<Ran> {
            let words: Vec<&str> = line.strip_prefix("pactl ")?.split(' ').collect();
            let mut state = self.0.lock().unwrap();
            let ok = |out: String| Some(Ran { ok: true, out });
            let fail = || Some(Ran { ok: false, out: String::new() });
            let sink_index = |state: &PulseState, name: &str| state.sinks.iter().position(|sink| sink == name).map(|i| i as u32 + 40);
            match words.as_slice() {
                ["info"] => ok(format!("Server Name: fake\nDefault Sink: {}\nDefault Source: {}.monitor\n", state.default, state.default)),
                ["get-default-sink"] if !state.no_get_default => ok(format!("{}\n", state.default)),
                ["set-default-sink", name] if state.sinks.iter().any(|sink| sink == name) => {
                    state.default = name.to_string();
                    ok(String::new())
                }
                ["list", "short", "sinks"] => ok(state.sinks.iter().map(|name| format!("{}\t{name}\tPipeWire\tfloat32le 2ch 48000Hz\tRUNNING\n", sink_index(&state, name).unwrap())).collect()),
                ["list", "short", "modules"] => ok(state.modules.iter().map(|(index, name, arguments)| format!("{index}\t{name}\t{arguments}\t\n")).collect()),
                ["-f", "json", "list", what @ ("sink-inputs" | "clients")] if !state.no_json => {
                    let list: Vec<Value> = state
                        .streams
                        .iter()
                        .map(|stream| {
                            let object = |pairs: &[(String, String)]| Value::Object(pairs.iter().map(|(k, v)| (k.clone(), json!(v))).collect());
                            if *what == "clients" {
                                json!({ "index": stream.index + 1000, "driver": "PipeWire", "owner_module": "2", "properties": object(&stream.client_properties) })
                            } else {
                                // As the real one: the owner module and the client are text, the sink a number.
                                let client = stream.owner_module.is_none().then(|| (stream.index + 1000).to_string());
                                json!({ "index": stream.index, "driver": "PipeWire", "owner_module": stream.owner_module.map(|m| m.to_string()), "client": client, "sink": sink_index(&state, &stream.sink), "properties": object(&stream.properties) })
                            }
                        })
                        .collect();
                    ok(Value::Array(list).to_string())
                }
                ["list", what @ ("sink-inputs" | "clients")] => {
                    let mut out = String::new();
                    for stream in &state.streams {
                        let lines = |pairs: &[(String, String)]| pairs.iter().map(|(k, v)| format!("\t\t{k} = \"{}\"\n", v.replace('"', "\\\""))).collect::<String>();
                        if *what == "clients" {
                            out += &format!("Client #{}\n\tDriver: PipeWire\n\tOwner Module: 2\n\tProperties:\n{}\n", stream.index + 1000, lines(&stream.client_properties));
                        } else {
                            let owner = stream.owner_module.map_or("n/a".to_string(), |m| m.to_string());
                            let client = if stream.owner_module.is_none() { (stream.index + 1000).to_string() } else { "n/a".into() };
                            // In German, to prove no label is read.
                            out += &format!(
                                "Ziel-Eingabe #{}\n\tTreiber: PipeWire\n\tBesitzer-Modul: {owner}\n\tClient: {client}\n\tZiel: {}\n\tAbtastwert-Angabe: s16le 2ch 48000Hz\n\tLautstärke: front-left: 65536 / 100% / 0,00 dB\n\tEigenschaften:\n{}\n",
                                stream.index,
                                sink_index(&state, &stream.sink).unwrap(),
                                lines(&stream.properties)
                            );
                        }
                    }
                    ok(out)
                }
                ["load-module", "module-null-sink", arguments @ ..] => {
                    let name = arguments.iter().find_map(|argument| argument.strip_prefix("sink_name="))?.to_string();
                    state.next += 1;
                    let index = state.next;
                    state.sinks.push(name.clone());
                    state.modules.push((index, "module-null-sink".into(), arguments.join(" ")));
                    if state.switch_on_connect {
                        state.default = name.clone();
                        state.streams.iter_mut().for_each(|stream| stream.sink = name.clone());
                    }
                    ok(format!("{index}\n"))
                }
                ["load-module", "module-loopback", arguments @ ..] => {
                    let sink = arguments.iter().find_map(|argument| argument.strip_prefix("sink="))?.to_string();
                    if state.loopback_fails || !state.sinks.contains(&sink) {
                        return fail();
                    }
                    state.next += 2;
                    let index = state.next;
                    state.modules.push((index, "module-loopback".into(), arguments.join(" ")));
                    state.streams.push(App { index: index - 1, sink, owner_module: Some(index), properties: props(&[("media.name", "loopback-26-12 output"), ("pulse.module.id", &index.to_string())]), client_properties: Vec::new() });
                    ok(format!("{index}\n"))
                }
                ["unload-module", index] => {
                    let index: u32 = index.parse().ok()?;
                    let Some(at) = state.modules.iter().position(|(module, _, _)| *module == index) else { return fail() };
                    let (_, name, arguments) = state.modules.remove(at);
                    if name == "module-null-sink" {
                        // The server finds streams on a sink that goes away a new home.
                        let gone = arguments.split(' ').find_map(|a| a.strip_prefix("sink_name=")).unwrap_or_default().to_string();
                        state.sinks.retain(|sink| *sink != gone);
                        let default = state.default.clone();
                        state.streams.iter_mut().filter(|stream| stream.sink == gone).for_each(|stream| stream.sink = default.clone());
                    } else {
                        state.streams.retain(|stream| stream.owner_module != Some(index));
                    }
                    ok(String::new())
                }
                ["move-sink-input", index, sink] => {
                    let index: u32 = index.parse().ok()?;
                    if !state.sinks.iter().any(|name| name == sink) {
                        return fail();
                    }
                    match state.streams.iter_mut().find(|stream| stream.index == index) {
                        Some(stream) => {
                            stream.sink = sink.to_string();
                            ok(String::new())
                        }
                        None => fail(),
                    }
                }
                _ => fail(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::FakePulse;
    use super::*;
    use crate::system::fake::FakeSystem;
    use crate::system::Os;
    use serde_json::json;

    const WINDOW: &str = "4194326\r\nTest Game\r\nffplay";

    /// A machine with a game (process 40, window 4194326) and a browser.
    fn machine() -> (FakePulse, FakeSystem) {
        let pulse = FakePulse::new();
        let sys = pulse.on(FakeSystem::new(Os::Linux)).with_run("xprop -id 4194326 _NET_WM_PID", true, "_NET_WM_PID(CARDINAL) = 40\n");
        (pulse, sys)
    }

    fn game(sys: &FakeSystem) -> Game {
        Game::of_window(sys, &json!(WINDOW))
    }

    fn pactl_calls(sys: &FakeSystem, what: &str) -> Vec<String> {
        sys.ran.lock().unwrap().iter().filter(|line| line.starts_with(&format!("pactl {what}"))).cloned().collect()
    }

    #[test]
    fn a_window_is_known_by_its_process_class_and_title() {
        let (_, sys) = machine();
        assert_eq!(game(&sys), Game::Window { pid: Some(40), class: "ffplay".into(), title: "Test Game".into() });
        // No xprop, or a window that has no process id: the names remain.
        let bare = FakeSystem::new(Os::Linux);
        assert_eq!(Game::of_window(&bare, &json!(WINDOW)), Game::Window { pid: None, class: "ffplay".into(), title: "Test Game".into() });
        // The Wayland dialog's stand-in value says nothing at all.
        assert_eq!(Game::of_window(&bare, &json!("system-dialog")), Game::Window { pid: None, class: String::new(), title: String::new() });
    }

    #[test]
    fn the_game_is_moved_and_the_browser_is_not() {
        let (pulse, sys) = machine();
        let game_stream = pulse.play("Test Game", "ffplay", 40);
        let browser = pulse.play("Firefox", "firefox", 41);

        let mut router = Router::start(&sys, game(&sys)).unwrap();
        assert_eq!(pulse.sink_of(game_stream), SINK);
        assert_eq!(pulse.sink_of(browser), "speakers");
        assert_eq!(pulse.modules(), ["module-null-sink", "module-loopback"]);
        // The person hears the game through a loopback from our monitor to
        // their own output, and never the other way round.
        let (_, _, loopback) = pulse.change(|s| s.modules[1].clone());
        assert_eq!(loopback, "source=smashclips_game.monitor sink=speakers latency_msec=20");
        assert_eq!(router.refresh(&sys), Heard { streams: 1, apps: vec!["Test Game".into(), "Firefox".into()] });
        // Only the game was ever moved.
        assert_eq!(pactl_calls(&sys, "move-sink-input"), [format!("pactl move-sink-input {game_stream} {SINK}")]);

        router.stop(&sys);
        assert_eq!(pulse.sink_of(game_stream), "speakers");
        assert_eq!(pulse.sink_of(browser), "speakers");
        assert!(pulse.modules().is_empty());
        assert!(!pulse.has_sink());
        assert_eq!(pulse.change(|s| s.streams.len()), 2, "the loopback's own stream went with its module");
    }

    #[test]
    fn a_game_that_talks_to_pipewire_itself_is_found_through_its_client() {
        // What SDL games look like: no process on the stream (seen with
        // ffplay in docker/), and a name that is not the window's class.
        let (pulse, sys) = machine();
        let stream = pulse.play_native("SDL Application", "game.bin", 40);
        let mut router = Router::start(&sys, game(&sys)).unwrap();
        assert_eq!(pulse.sink_of(stream), SINK);
        assert_eq!(router.refresh(&sys).streams, 1);
        router.stop(&sys);
    }

    #[test]
    fn sound_from_a_process_the_game_started_counts_as_the_games() {
        // The window belongs to a launcher (40); the sound comes from its
        // grandchild (77). Process 90 is somebody else's.
        let (pulse, sys) = machine();
        let sys = sys.with_text("/proc/77/stat", "77 (game (x86) bin) S 60 77 1 0 -1").with_text("/proc/60/stat", "60 (sh) S 40 60 1 0 -1").with_text("/proc/90/stat", "90 (other) S 1 90 1 0 -1");
        let child = pulse.play("Engine", "engine", 77);
        let other = pulse.play("Music", "player", 90);
        let router = Router::start(&sys, game(&sys)).unwrap();
        assert_eq!(pulse.sink_of(child), SINK);
        assert_eq!(pulse.sink_of(other), "speakers");
        router.stop(&sys);
    }

    #[test]
    fn without_a_process_id_the_window_class_or_title_decides() {
        let (pulse, _) = machine();
        // No xprop on this machine.
        let sys = pulse.on(FakeSystem::new(Os::Linux));
        let by_class = pulse.play("Some Engine", "FFplay", 40);
        let by_title = pulse.play("test game", "launcher", 50);
        let neither = pulse.play("Firefox", "firefox", 41);
        let router = Router::start(&sys, game(&sys)).unwrap();
        assert_eq!(pulse.sink_of(by_class), SINK);
        assert_eq!(pulse.sink_of(by_title), SINK);
        assert_eq!(pulse.sink_of(neither), "speakers");
        router.stop(&sys);
    }

    #[test]
    fn streams_opened_later_are_moved_too_and_each_goes_back_where_it_was() {
        let (pulse, sys) = machine();
        pulse.change(|s| s.sinks.push("headset".into()));
        let mut router = Router::start(&sys, game(&sys)).unwrap();
        // Nothing yet: the game is silent, others are listed to choose from.
        pulse.play("Firefox", "firefox", 41);
        assert_eq!(router.refresh(&sys), Heard { streams: 0, apps: vec!["Firefox".into()] });

        // The game opens one stream on the speakers and one on the headset.
        let first = pulse.play("Test Game", "ffplay", 40);
        let second = pulse.play("Test Game", "ffplay", 40);
        pulse.change(|s| s.streams.iter_mut().find(|stream| stream.index == second).unwrap().sink = "headset".into());
        assert_eq!(router.refresh(&sys).streams, 2);
        assert_eq!((pulse.sink_of(first), pulse.sink_of(second)), (SINK.to_string(), SINK.to_string()));

        // A new level: the first stream closes and another opens.
        pulse.close(first);
        let third = pulse.play("Test Game", "ffplay", 40);
        assert_eq!(router.refresh(&sys).streams, 2);
        assert_eq!(pulse.sink_of(third), SINK);

        router.stop(&sys);
        assert_eq!(pulse.sink_of(second), "headset");
        assert_eq!(pulse.sink_of(third), "speakers");
    }

    #[test]
    fn a_stream_whose_sink_is_gone_goes_to_the_speakers() {
        let (pulse, sys) = machine();
        pulse.change(|s| s.sinks.push("headset".into()));
        let stream = pulse.play("Test Game", "ffplay", 40);
        pulse.change(|s| s.streams[0].sink = "headset".into());
        let router = Router::start(&sys, game(&sys)).unwrap();
        pulse.change(|s| s.sinks.retain(|sink| sink != "headset"));
        router.stop(&sys);
        assert_eq!(pulse.sink_of(stream), "speakers");
    }

    #[test]
    fn anything_else_that_lands_on_the_games_sink_is_sent_back() {
        let (pulse, sys) = machine();
        let game_stream = pulse.play("Test Game", "ffplay", 40);
        let mut router = Router::start(&sys, game(&sys)).unwrap();
        // The browser ends up on our sink (the person moved it by mistake).
        let browser = pulse.play("Firefox", "firefox", 41);
        pulse.change(|s| s.streams.iter_mut().find(|stream| stream.index == browser).unwrap().sink = SINK.into());
        assert_eq!(router.refresh(&sys).streams, 1);
        assert_eq!(pulse.sink_of(browser), "speakers");
        assert_eq!(pulse.sink_of(game_stream), SINK);
        router.stop(&sys);
    }

    #[test]
    fn a_server_that_switches_to_new_sinks_is_put_right() {
        // PulseAudio with module-switch-on-connect: our sink becomes the
        // default and the browser follows it. Both are undone at once.
        let (pulse, sys) = machine();
        pulse.change(|s| s.switch_on_connect = true);
        let game_stream = pulse.play("Test Game", "ffplay", 40);
        let browser = pulse.play("Firefox", "firefox", 41);
        let router = Router::start(&sys, game(&sys)).unwrap();
        assert_eq!(pulse.change(|s| s.default.clone()), "speakers");
        assert_eq!(pulse.sink_of(browser), "speakers");
        assert_eq!(pulse.sink_of(game_stream), SINK);
        // The loopback plays to the speakers, never into our own sink.
        assert!(pulse.change(|s| s.modules[1].2.contains("sink=speakers")));
        router.stop(&sys);
        assert_eq!(pulse.sink_of(game_stream), "speakers");
    }

    #[test]
    fn choosing_an_application_by_hand_replaces_the_guess() {
        let (pulse, sys) = machine();
        let wrong = pulse.play("Test Game", "ffplay", 40);
        let right = pulse.play("Proton Game", "wine64-preloader", 300);
        let mut router = Router::start(&sys, game(&sys)).unwrap();
        assert_eq!(pulse.sink_of(wrong), SINK);
        router.game = Game::App("proton game".into());
        assert_eq!(router.refresh(&sys).streams, 1);
        assert_eq!(pulse.sink_of(right), SINK);
        assert_eq!(pulse.sink_of(wrong), "speakers");
        router.stop(&sys);
        assert_eq!(pulse.sink_of(right), "speakers");
    }

    #[test]
    fn the_loopback_is_never_taken_for_an_application() {
        let (pulse, sys) = machine();
        pulse.play("Test Game", "ffplay", 40);
        let mut router = Router::start(&sys, game(&sys)).unwrap();
        assert_eq!(router.refresh(&sys).apps, ["Test Game"]);
        // Even when asked for by name it stays where it is: moving it onto
        // our sink would feed the sink its own sound.
        router.game = Game::App("loopback-26-12 output".into());
        assert_eq!(router.refresh(&sys).streams, 0);
        assert!(pulse.change(|s| s.streams.iter().filter(|stream| stream.owner_module.is_some()).all(|stream| stream.sink == "speakers")));
        router.stop(&sys);
    }

    #[test]
    fn leftovers_of_a_crashed_run_are_removed_at_the_next_start() {
        let (pulse, sys) = machine();
        let game_stream = pulse.play("Test Game", "ffplay", 40);
        let browser = pulse.play("Firefox", "firefox", 41);
        // The person has a null sink and a loopback of their own.
        pulse.change(|s| {
            s.sinks.push("mine".into());
            s.modules.push((7, "module-null-sink".into(), "sink_name=mine".into()));
            s.modules.push((8, "module-loopback".into(), "source=mine.monitor sink=speakers".into()));
        });
        // A feed starts and the companion dies: the router is never stopped.
        std::mem::forget(Router::start(&sys, game(&sys)).unwrap());
        assert_eq!(pulse.sink_of(game_stream), SINK);
        assert_eq!(pulse.modules().len(), 4);

        let done = clean_up(&sys);
        assert_eq!(done.len(), 2, "{done:?}");
        assert!(done[0].contains("1 application(s)") && done[0].contains("speakers"), "{done:?}");
        assert_eq!(pulse.sink_of(game_stream), "speakers");
        assert_eq!(pulse.sink_of(browser), "speakers");
        assert!(!pulse.has_sink());
        // Their own modules are untouched.
        assert_eq!(pulse.change(|s| s.modules.iter().map(|m| m.0).collect::<Vec<_>>()), [7, 8]);
        // The stream was moved back by us, not left to the server.
        assert!(pactl_calls(&sys, "move-sink-input").contains(&format!("pactl move-sink-input {game_stream} speakers")));

        // Nothing left: the next look asks one question and changes nothing.
        let before = sys.ran.lock().unwrap().len();
        assert!(clean_up(&sys).is_empty());
        assert_eq!(sys.ran.lock().unwrap()[before..], ["pactl list short modules"]);
    }

    #[test]
    fn a_new_feed_first_removes_what_the_last_one_left() {
        let (pulse, sys) = machine();
        let game_stream = pulse.play("Test Game", "ffplay", 40);
        std::mem::forget(Router::start(&sys, game(&sys)).unwrap());
        let router = Router::start(&sys, game(&sys)).unwrap();
        assert_eq!(pulse.modules(), ["module-null-sink", "module-loopback"]);
        assert_eq!(pulse.change(|s| s.sinks.clone()), ["speakers", SINK]);
        router.stop(&sys);
        assert_eq!(pulse.sink_of(game_stream), "speakers");
        assert!(pulse.modules().is_empty());
    }

    #[test]
    fn an_old_pactl_without_json_is_read_as_text_in_any_language() {
        let (pulse, sys) = machine();
        pulse.change(|s| {
            s.no_json = true;
            s.no_get_default = true;
        });
        let game_stream = pulse.play_native("A \"quoted\" name", "game.bin", 40);
        let browser = pulse.play("Firefox", "firefox", 41);
        let found = streams(&sys).unwrap();
        assert_eq!(found[0], Stream { index: game_stream, sink: 40, owner_module: None, pids: vec![40], binary: Some("game.bin".into()), app: Some("A \"quoted\" name".into()) });
        let mut router = Router::start(&sys, game(&sys)).unwrap();
        assert_eq!(pulse.sink_of(game_stream), SINK);
        assert_eq!(pulse.sink_of(browser), "speakers");
        // The loopback's stream was recognised as the server's own.
        assert_eq!(router.refresh(&sys).apps.len(), 2);
        router.stop(&sys);
        assert_eq!(pulse.sink_of(game_stream), "speakers");
        assert!(pulse.modules().is_empty());
    }

    #[test]
    fn real_pactl_json_is_understood() {
        // Cut down from pactl 17.0 against pipewire-pulse 1.6.12.
        let inputs = r#"[{"index":54,"driver":"PipeWire","owner_module":null,"client":"53","sink":42,"corked":false,
            "properties":{"application.name":"Room voices","application.process.id":"41","application.process.binary":"ffmpeg","media.name":"room"}},
          {"index":63,"driver":"PipeWire","owner_module":null,"client":"62","sink":42,"properties":{"media.role":"game","application.name":"ffplay","node.name":"ffplay"}},
          {"index":89,"driver":"PipeWire","owner_module":"536870918","client":null,"sink":42,"properties":{"pulse.module.id":"536870918","media.name":"loopback-26-12 output"}}]"#;
        let clients = r#"[{"index":62,"driver":"PipeWire","owner_module":"2","properties":{"pipewire.sec.pid":"40","application.name":"ffplay","application.process.binary":"ffplay","application.process.id":"40"}},
          {"index":53,"driver":"PipeWire","owner_module":"2","properties":{"pipewire.sec.pid":"26","application.process.id":"41","application.process.binary":"ffmpeg"}}]"#;
        let sys = FakeSystem::new(Os::Linux).with_run("pactl -f json list sink-inputs", true, inputs).with_run("pactl -f json list clients", true, clients);
        let found = streams(&sys).unwrap();
        assert_eq!(found[0], Stream { index: 54, sink: 42, owner_module: None, pids: vec![41, 26], binary: Some("ffmpeg".into()), app: Some("Room voices".into()) });
        assert_eq!(found[1], Stream { index: 63, sink: 42, owner_module: None, pids: vec![40], binary: Some("ffplay".into()), app: Some("ffplay".into()) });
        assert_eq!(found[2].owner_module, Some(536870918));
        assert_eq!(apps(&found), ["Room voices", "ffplay"]);
        // The room's stream also carries the sound server's own process id
        // (26); that never makes it a game's.
        let game = Game::Window { pid: Some(40), class: "ffplay".into(), title: "Test Game".into() };
        let orphan = |_: u32| None;
        assert_eq!(found.iter().map(|stream| game.is(stream, &orphan)).collect::<Vec<_>>(), [false, true, false]);
    }

    #[test]
    fn says_why_when_there_is_no_pactl_or_no_server() {
        let none = FakeSystem::new(Os::Linux);
        assert!(unavailable(&none).unwrap().contains("pactl"));
        assert!(Router::start(&none, Game::App("x".into())).unwrap_err().contains("picture only"));
        assert!(clean_up(&none).is_empty());
        let down = FakeSystem::new(Os::Linux).with_run("pactl info", false, "");
        assert!(unavailable(&down).unwrap().contains("sound server"));
        let (_, sys) = machine();
        assert_eq!(unavailable(&sys), None);
    }

    #[test]
    fn a_loopback_that_cannot_be_made_leaves_nothing_behind() {
        let (pulse, sys) = machine();
        pulse.change(|s| s.loopback_fails = true);
        let game_stream = pulse.play("Test Game", "ffplay", 40);
        assert!(Router::start(&sys, game(&sys)).is_err());
        assert!(pulse.modules().is_empty());
        assert_eq!(pulse.sink_of(game_stream), "speakers");
    }

    #[test]
    fn the_plugin_route_is_given_the_games_program_name_and_moves_nothing() {
        let (pulse, sys) = machine();
        pulse.play("Firefox", "firefox", 41);
        assert_eq!(find(&sys, &game(&sys)), (None, vec!["Firefox".to_string()]));
        pulse.play_native("SDL Application", "game.bin", 40);
        assert_eq!(find(&sys, &game(&sys)).0.as_deref(), Some("game.bin"));
        assert_eq!(find(&sys, &Game::App("Firefox".into())).0.as_deref(), Some("Firefox"));
        assert!(pactl_calls(&sys, "move-sink-input").is_empty() && pactl_calls(&sys, "load-module").is_empty());
        // No pactl at all: the window's class has to do.
        let bare = FakeSystem::new(Os::Linux);
        assert_eq!(find(&bare, &Game::of_window(&bare, &json!(WINDOW))).0.as_deref(), Some("ffplay"));
        assert_eq!(find(&bare, &Game::of_window(&bare, &json!("system-dialog"))).0, None);
    }
}
