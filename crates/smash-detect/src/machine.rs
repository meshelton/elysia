//! Turns per-frame readings and sound hits into observations.
//!
//! Single frames lie: a flash hides the HUD, a hit shakes it, a bright
//! background drowns a line. So nothing here acts on one frame. A HUD has to
//! be there for a second before a game is open; a stock has to stay gone for
//! a second before it is a KO; names and characters are votes over the whole
//! game; a splash has to be seen twice; results have to be read the same way
//! twice.
//!
//! The observation format is described in OBSERVATIONS.md.

use crate::hud::{Guess, LineColour};
use crate::reader::FrameReading;
use crate::sound::SoundHit;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Observation {
    pub kind: String,
    /// Seconds on the recording's own timeline.
    pub at: f64,
    pub data: Value,
}

fn round(value: f64, places: i32) -> f64 {
    let scale = 10f64.powi(places);
    (value * scale).round() / scale
}

fn obs(kind: &str, at: f64, data: Value) -> Observation {
    Observation { kind: kind.to_string(), at: round(at, 2), data }
}

/// The numbers the machine judges by. Times are in seconds, so the frame
/// rate can change without retuning.
#[derive(Clone, Debug)]
pub struct Settings {
    /// A HUD seen in at least `hud_open_share` of the frames of the last
    /// `hud_open_window` seconds opens a game.
    pub hud_open_window: f64,
    pub hud_open_share: f64,
    /// No HUD for this long, with no "GAME!", closes a game as lost. Long,
    /// because the screen can go dark for a while mid-game (seen once: 18 s).
    pub hud_lost_after: f64,
    /// A splash counts when it matches this well in two frames within 0.7 s.
    pub go_min: f32,
    pub game_min: f32,
    /// Sound and picture evidence of the same moment are merged when they
    /// are within this many seconds; an observation waits this long for its
    /// other half.
    pub merge_window: f64,
    /// A stock count has to stay lower for this long to be a KO (a KO'd
    /// player is away for longer than this; a shaking meter is not).
    pub ko_hold: f64,
    /// A name / character reading counts as a vote when its match is at
    /// least this good and beats the runner-up by the margin.
    pub name_min: f32,
    pub name_margin: f32,
    pub character_min: f32,
    pub character_margin: f32,
    /// A label is reported when it won at least this share of the readings.
    pub vote_share: f64,
    /// The first `hud` observation of a game is sent after this many
    /// seconds of HUD.
    pub hud_report_after: f64,
    /// The lobby bar has to match this well for the screen to be the lobby.
    pub lobby_min: f32,
    /// A lower stock count has to be seen in this many frames as well as for
    /// `ko_hold` seconds.
    pub ko_frames: u32,
    /// The stock that ends a game: its icon has to be missing in this many
    /// frames after "GAME!" is called.
    pub last_ko_frames: u32,
    /// ... and the first of those frames no later than this after the call.
    pub last_ko_after_call: f64,
    /// A splash has to match in two frames within this many seconds...
    pub splash_window: f64,
    /// ... or in one frame this well (`None`: one frame is never enough). At
    /// one picture a second the "GO!" splash (0.8 s) is in one picture at
    /// most, "GAME!" often in one.
    pub splash_single_min: Option<f32>,
    /// The starting stock count is the most common of this many readings.
    pub first_counts: usize,
    /// A screen (lobby or not) has to show in this many frames in a row.
    pub screen_frames: u32,
    /// The results screen is done when no digits were read for this long.
    pub results_gap: f64,
    /// Damage numbers are reported at all. Off for a live feed at about one
    /// picture a second: "the same number twice in a row" then means a
    /// number that stood for a second, which most do not.
    pub report_percent: bool,
    /// A player's last stock going, while the game is on, has to be seen
    /// gone in this many frames in a row (`None`: as any other stock). At
    /// high damage the game blinks the last icon grey about once a second,
    /// and pictures taken once a second can catch it grey twice or three
    /// times running; an icon gone for good is gone in every picture after.
    /// A player who goes out as "GAME!" is called is told at the call.
    pub last_stock_frames: Option<u32>,
    /// A results screen seen in one frame only is believed when its weakest
    /// digit matches at least this well. `None`: one frame is never enough.
    pub results_single_min: Option<f32>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            hud_open_window: 1.6,
            hud_open_share: 0.6,
            hud_lost_after: 30.0,
            go_min: 0.55,
            game_min: 0.55,
            merge_window: 2.5,
            ko_hold: 1.6,
            name_min: 0.65,
            name_margin: 0.08,
            character_min: 0.65,
            character_margin: 0.05,
            vote_share: 0.5,
            hud_report_after: 8.0,
            lobby_min: 0.7,
            ko_frames: 5,
            last_ko_frames: 3,
            last_ko_after_call: 1.0,
            splash_window: 0.7,
            splash_single_min: None,
            first_counts: 10,
            screen_frames: 3,
            results_gap: 2.0,
            report_percent: true,
            last_stock_frames: None,
            results_single_min: None,
        }
    }
}

impl Settings {
    /// The settings for pictures arriving at about `fps` a second. Five a
    /// second (a recording read offline) gives the defaults everything was
    /// first measured with. Fewer stretch the windows that count frames, so
    /// that each still sees a few: at one a second a HUD needs 3.2 s to open
    /// a game instead of 1.6, and a KO three frames over two seconds instead
    /// of five frames over 1.6 s. What cannot work at one a second is said
    /// in docs/spikes/smash-detector.md.
    pub fn for_rate(fps: f64) -> Settings {
        let d = Settings::default();
        if fps >= 4.0 {
            return d;
        }
        let gap = 1.0 / fps.max(0.2);
        Settings {
            hud_open_window: d.hud_open_window.max(3.2 * gap),
            ko_hold: d.ko_hold.max(2.0 * gap - 0.1),
            ko_frames: 3,
            // The HUD goes a second or two after the call, so one picture may be all there is;
            // two players gone at once (one only blinking) is still no answer.
            last_ko_frames: 1,
            // The first picture after the call can be a second after it.
            last_ko_after_call: 1.0 + gap,
            splash_window: d.splash_window.max(1.2 * gap),
            // On the one night: a single picture at 0.7 or more caught "GAME!" in all 30 games and
            // "GO!" in 21, with no picture anywhere else in the night that high.
            splash_single_min: Some(0.7),
            first_counts: 4,
            screen_frames: 2,
            results_gap: d.results_gap.max(2.5 * gap),
            report_percent: false,
            last_stock_frames: Some(6),
            results_single_min: Some(0.75),
            ..d
        }
    }
}

/// Votes for one label slot (a port's name or character).
#[derive(Default, Clone)]
struct Votes {
    /// label -> (votes, summed score)
    tally: HashMap<String, (u32, f32)>,
    /// Readings taken, whether or not they produced a vote.
    readings: u32,
}

impl Votes {
    fn add(&mut self, guess: &Guess, min: f32, margin: f32) {
        self.readings += 1;
        if guess.score >= min && guess.score - guess.runner_up >= margin {
            let e = self.tally.entry(guess.label.clone()).or_insert((0, 0.0));
            e.0 += 1;
            e.1 += guess.score;
        }
    }

    /// The winning label with a confidence (its share of the readings times
    /// its mean match), or "unknown" with the confidence that it is unknown.
    fn result(&self, share: f64) -> (String, f64) {
        let best = self.tally.iter().max_by(|a, b| a.1 .0.cmp(&b.1 .0).then(a.0.cmp(b.0)));
        match best {
            Some((label, (n, sum))) if self.readings >= 3 && *n as f64 >= share * self.readings as f64 => {
                (label.clone(), (*n as f64 / self.readings as f64) * (*sum as f64 / *n as f64))
            }
            _ => ("unknown".to_string(), 0.0),
        }
    }
}

#[derive(Clone)]
struct SlotTrack {
    colours: HashMap<LineColour, u32>,
    names: Votes,
    characters: Votes,
    /// The stock count believed so far.
    stocks: Option<u8>,
    /// The first counted readings, to settle the starting count.
    first_counts: Vec<u8>,
    /// A lower count seen since `.1`, in `.2` frames so far.
    lower: Option<(u8, f64, u32)>,
    /// The damage number last reported, and the one being confirmed:
    /// (value, first read at, times read).
    percent: Option<u16>,
    percent_candidate: Option<(u16, f64, u32)>,
    /// The damage number believed when the stock count first read lower.
    percent_before: Option<u16>,
}

impl SlotTrack {
    fn new() -> Self {
        SlotTrack {
            colours: HashMap::new(),
            names: Votes::default(),
            characters: Votes::default(),
            stocks: None,
            first_counts: Vec::new(),
            lower: None,
            percent: None,
            percent_candidate: None,
            percent_before: None,
        }
    }

    fn colour(&self) -> Option<LineColour> {
        self.colours.iter().max_by_key(|(c, n)| (**n, **c as u8)).map(|(c, _)| *c)
    }
}

struct Game {
    hud_since: f64,
    last_hud: f64,
    players: usize,
    slots: Vec<SlotTrack>,
    reported: bool,
    go_seen: bool,
}

/// Evidence of one moment ("GO!" or "GAME!") from sound and from picture,
/// waiting to be sent as one observation.
#[derive(Default)]
struct Mark {
    sound: Option<(f64, f32)>,
    picture: Option<(f64, f32)>,
    /// Recent frames' splash matches, to ask for two good ones close together.
    recent: VecDeque<(f64, f32)>,
    /// Nothing more is sent before this time (one splash lasts over a second).
    quiet_until: f64,
    /// The time of the moment last sent.
    sent_at: Option<f64>,
}

impl Mark {
    fn first_at(&self) -> Option<f64> {
        match (self.sound, self.picture) {
            (Some(s), Some(p)) => Some(s.0.min(p.0)),
            (Some(s), None) => Some(s.0),
            (None, Some(p)) => Some(p.0),
            (None, None) => None,
        }
    }

    /// A sound hit. One that is about a moment already sent (a live matcher
    /// can be seconds late, and the splash alone was enough) is dropped.
    fn hear(&mut self, at: f64, score: f32) {
        let told = self.sent_at.map_or(false, |sent| (at - sent).abs() < 10.0);
        if self.sound.is_none() && !told {
            self.sound = Some((at, score));
        }
    }

    fn see_frame(&mut self, at: f64, score: f32, min: f32, window: f64, single_min: Option<f32>) {
        self.recent.push_back((at, score));
        while self.recent.front().map_or(false, |f| at - f.0 > window) {
            self.recent.pop_front();
        }
        if at < self.quiet_until || self.picture.is_some() {
            return;
        }
        let good: Vec<&(f64, f32)> = self.recent.iter().filter(|f| f.1 >= min).collect();
        if good.len() >= 2 || single_min.map_or(false, |single| score >= single) {
            let best = good.iter().map(|f| f.1).fold(-1.0, f32::max);
            self.picture = Some((good[0].0, best));
        }
    }

    /// Once the evidence is `window` seconds old, hand it over.
    fn take(&mut self, now: f64, window: f64) -> Option<(f64, Value)> {
        let first = self.first_at()?;
        if now - first < window {
            return None;
        }
        let (sound, picture) = (self.sound.take(), self.picture.take());
        self.quiet_until = now + 8.0;
        let mut sources = Vec::new();
        if sound.is_some() {
            sources.push("sound");
        }
        if picture.is_some() {
            sources.push("picture");
        }
        // The sound's time is the finer one (20 ms steps against frames).
        let at = sound.map(|s| s.0).or(picture.map(|p| p.0)).unwrap();
        self.sent_at = Some(at);
        Some((
            at,
            json!({
                "sources": sources,
                "soundAt": sound.map(|s| round(s.0, 2)),
                "soundScore": sound.map(|s| round(s.1 as f64, 3)),
                "pictureAt": picture.map(|p| round(p.0, 2)),
                "pictureScore": picture.map(|p| round(p.1 as f64, 3)),
            }),
        ))
    }
}

pub struct Machine {
    pub settings: Settings,
    recent_hud: VecDeque<(f64, Option<usize>)>,
    game: Option<Game>,
    go: Mark,
    set: Mark,
    sounds: VecDeque<SoundHit>,
    /// Results readings of the screen that is up now: (first seen, votes).
    results: Option<(f64, f64, HashMap<(usize, Vec<u8>), (u32, f32)>)>,
    results_quiet_until: f64,
    /// No game opens before this time: the HUD stays up for a couple of
    /// seconds under the "GAME!" splash.
    no_game_until: f64,
    screen: &'static str,
    screen_run: (&'static str, u32),
    now: f64,
}

impl Default for Machine {
    fn default() -> Self {
        Machine::new(Settings::default())
    }
}

impl Machine {
    pub fn new(settings: Settings) -> Machine {
        Machine {
            settings,
            recent_hud: VecDeque::new(),
            game: None,
            go: Mark::default(),
            set: Mark::default(),
            sounds: VecDeque::new(),
            results: None,
            results_quiet_until: f64::MIN,
            no_game_until: f64::MIN,
            screen: "other",
            screen_run: ("other", 0),
            now: 0.0,
        }
    }

    /// Hand in a sound hit. Hits may arrive late (the matcher needs the whole
    /// sound before it can score it) but should arrive within
    /// `merge_window` of frames of the same moment.
    pub fn push_sound(&mut self, hit: SoundHit) {
        self.sounds.push_back(hit);
    }

    /// Hand in the next frame's reading; returns what can be said now.
    pub fn push_frame(&mut self, r: &FrameReading) -> Vec<Observation> {
        let mut out = Vec::new();
        let s = self.settings.clone();
        self.now = r.at;

        while let Some(hit) = self.sounds.pop_front() {
            let mark = if hit.name == "countdown" { &mut self.go } else { &mut self.set };
            mark.hear(hit.at, hit.score);
        }
        self.go.see_frame(r.at, r.go_splash, s.go_min, s.splash_window, s.splash_single_min);
        self.set.see_frame(r.at, r.game_splash, s.game_min, s.splash_window, s.splash_single_min);

        // Open a game when the HUD has been there for a moment.
        self.recent_hud.push_back((r.at, r.hud.as_ref().map(|h| h.players)));
        while self.recent_hud.front().map_or(false, |f| r.at - f.0 > s.hud_open_window) {
            self.recent_hud.pop_front();
        }
        if self.game.is_none() && self.recent_hud.len() >= 3 && r.at >= self.no_game_until {
            for players in [2usize, 3] {
                let with: Vec<f64> =
                    self.recent_hud.iter().filter(|f| f.1 == Some(players)).map(|f| f.0).collect();
                let span = r.at - self.recent_hud.front().unwrap().0;
                if with.len() as f64 >= s.hud_open_share * self.recent_hud.len() as f64
                    && span >= s.hud_open_window * 0.6
                {
                    self.game = Some(Game {
                        hud_since: with[0],
                        last_hud: r.at,
                        players,
                        slots: vec![SlotTrack::new(); players],
                        reported: false,
                        go_seen: false,
                    });
                    self.results = None;
                    self.set_screen("in-game", with[0], json!({ "players": players }), &mut out);
                    break;
                }
            }
        }

        if let Some(game) = &mut self.game {
            if let Some(hud) = r.hud.as_ref().filter(|h| h.players == game.players) {
                game.last_hud = r.at;
                for (i, slot) in hud.slots.iter().enumerate() {
                    let track = &mut game.slots[i];
                    if let Some(c) = slot.colour {
                        *track.colours.entry(c).or_insert(0) += 1;
                    }
                    if let Some(g) = &slot.name {
                        track.names.add(g, s.name_min, s.name_margin);
                    }
                    if let Some(g) = &slot.character {
                        track.characters.add(g, s.character_min, s.character_margin);
                    }
                    if let Some(count) = slot.stocks {
                        // A stock seen gone just after "GAME!" was called went
                        // at the call (the icon is seen gone a frame later).
                        let cap = self.set.first_at().unwrap_or(f64::MAX);
                        Self::track_stocks(track, i, count, r.at, &s, cap, &mut out);
                    }
                    if let Some(p) = &slot.percent {
                        // The same number twice in a row is believed. A number
                        // lower than the last one (and not 0, which follows a
                        // KO) has to be read four times: damage rarely goes
                        // down, and the usual misread is a dark hundreds
                        // digit going unseen (144 read as 44).
                        let (value, since, times) = match track.percent_candidate {
                            Some((value, since, times)) if value == p.value => (value, since, times + 1),
                            _ => (p.value, r.at, 1),
                        };
                        track.percent_candidate = Some((value, since, times));
                        let lower = value != 0 && track.percent.map_or(false, |last| value < last);
                        if times >= if lower { 4 } else { 2 } && track.percent != Some(value) {
                            track.percent = Some(value);
                            if s.report_percent {
                                out.push(obs("percent", since, json!({ "port": i + 1, "percent": value })));
                            }
                        }
                    }
                }
            }
            if !game.reported && r.at - game.hud_since >= s.hud_report_after {
                game.reported = true;
                out.push(obs("hud", r.at, hud_data(game, &s, false)));
            }
        }

        if let Some((at, data)) = self.go.take(r.at, s.merge_window) {
            if let Some(game) = &mut self.game {
                game.go_seen = true;
            }
            out.push(obs("go", at, data));
        }
        if let Some((at, mut data)) = self.set.take(r.at, s.merge_window) {
            self.no_game_until = r.at + 4.0;
            self.recent_hud.clear();
            if let Some(mut game) = self.game.take() {
                // The stock that ended the game went as "GAME!" was called,
                // with no time to wait the usual hold out. It is somebody's
                // last, and its icon has stayed gone since: of the players
                // on their last stock, the one whose icon has been missing
                // since about the call (within a second of it) for the most
                // frames (at least three). Only one, and only from the call:
                // the splash's flashes and its fading out hide other icons.
                let candidates: Vec<(usize, (u8, f64, u32))> = (0..game.players)
                    .filter(|&i| game.slots[i].stocks == Some(1))
                    .filter_map(|i| game.slots[i].lower.map(|l| (i, l)))
                    .filter(|(_, (level, since, frames))| *level == 0 && *frames >= s.last_ko_frames && *since <= at + s.last_ko_after_call)
                    .collect();
                // With few pictures a blinking icon can look gone as well:
                // two candidates then are no answer.
                let last = if s.last_stock_frames.is_some() && candidates.len() > 1 {
                    None
                } else {
                    candidates.into_iter().max_by_key(|(_, (_, _, frames))| *frames)
                };
                if let Some((i, (_, since, _))) = last {
                    let percent = game.slots[i].percent_before.take();
                    out.push(obs("ko", since.min(at), ko_data(i, 0, percent)));
                    game.slots[i].stocks = Some(0);
                }
                out.push(obs("hud", at, hud_data(&game, &s, true)));
                // Each meter's stock count as "GAME!" was called, so that
                // whoever is left standing can be told even when a KO went
                // unseen. The results screen is the better word on who won.
                data["meters"] = stock_meters(&game);
            }
            out.push(obs("game-set", at, data));
            self.set_screen("other", at, json!({}), &mut out);
        }
        // A HUD that went away without a "GAME!": the game is lost track of.
        if self.game.as_ref().map_or(false, |g| r.at - g.last_hud > s.hud_lost_after) {
            let game = self.game.take().unwrap();
            out.push(obs("hud", game.last_hud, hud_data(&game, &s, true)));
            self.set_screen("other", game.last_hud, json!({ "reason": "hud-lost" }), &mut out);
        }

        self.track_results(r, &mut out);

        // The lobby, when nothing else is going on.
        if self.game.is_none() {
            let class = if r.lobby >= s.lobby_min { "lobby" } else { "other" };
            if self.screen_run.0 == class {
                self.screen_run.1 += 1;
            } else {
                self.screen_run = (class, 1);
            }
            let wanted = match (self.screen, class) {
                ("results", "other") => "results", // results stay until the lobby shows
                (_, c) => c,
            };
            if self.screen_run.1 >= s.screen_frames && wanted != self.screen && self.results.is_none() {
                self.set_screen(wanted, r.at, json!({}), &mut out);
            }
        }
        out
    }

    /// Everything still pending when the recording ends.
    pub fn finish(&mut self) -> Vec<Observation> {
        let mut out = Vec::new();
        let s = self.settings.clone();
        let end = self.now + 1e6;
        while let Some(hit) = self.sounds.pop_front() {
            let mark = if hit.name == "countdown" { &mut self.go } else { &mut self.set };
            mark.hear(hit.at, hit.score);
        }
        if let Some((at, data)) = self.go.take(end, s.merge_window) {
            out.push(obs("go", at, data));
        }
        if let Some((at, mut data)) = self.set.take(end, s.merge_window) {
            if let Some(game) = self.game.take() {
                out.push(obs("hud", at, hud_data(&game, &s, true)));
                data["meters"] = stock_meters(&game);
            }
            out.push(obs("game-set", at, data));
        }
        if let Some(game) = self.game.take() {
            out.push(obs("hud", game.last_hud, hud_data(&game, &s, true)));
        }
        self.flush_results(&mut out);
        out
    }

    fn set_screen(&mut self, state: &'static str, at: f64, mut data: Value, out: &mut Vec<Observation>) {
        if self.screen == state {
            return;
        }
        self.screen = state;
        data["state"] = json!(state);
        out.push(obs("screen", at, data));
    }

    fn track_stocks(track: &mut SlotTrack, slot: usize, count: u8, at: f64, s: &Settings, cap: f64, out: &mut Vec<Observation>) {
        let Some(believed) = track.stocks else {
            // The starting count is the most common of the first ten readings.
            track.first_counts.push(count);
            if track.first_counts.len() >= s.first_counts {
                let mut tally = [0u32; 16];
                for &c in &track.first_counts {
                    tally[c.min(15) as usize] += 1;
                }
                let best = (0..16).max_by_key(|&c| (tally[c], c)).unwrap();
                track.stocks = Some(best as u8);
            }
            return;
        };
        if count >= believed {
            track.lower = None;
            return;
        }
        // Lower than believed: it has to stay at or below this for `hold`.
        let (level, since, frames) = match track.lower {
            Some((level, since, frames)) => (level.max(count), since, frames + 1),
            None => {
                // The damage they were at: the last number believed before
                // the icon went (the number goes back to 0 with the stock).
                track.percent_before = track.percent.filter(|p| *p > 0);
                (count, at, 1)
            }
        };
        track.lower = Some((level, since, frames));
        if level == 0 && s.last_stock_frames.map_or(false, |n| frames < n) {
            // Not yet: a blinking icon, or a candidate for the end of the game (see `Settings`).
            return;
        }
        if frames >= s.ko_frames && at - since >= s.ko_hold {
            let percent = track.percent_before.take();
            for left in (level..believed).rev() {
                out.push(obs("ko", since.min(cap), ko_data(slot, left, percent)));
            }
            track.stocks = Some(level);
            track.lower = None;
        }
    }

    fn track_results(&mut self, r: &FrameReading, out: &mut Vec<Observation>) {
        if let Some(res) = &r.results {
            if r.at >= self.results_quiet_until {
                let entry = self.results.get_or_insert_with(|| (r.at, r.at, HashMap::new()));
                entry.1 = r.at;
                let first = entry.2.is_empty();
                let e = entry.2.entry((res.players, res.places.clone())).or_insert((0, 0.0));
                e.0 += 1;
                e.1 = e.1.max(res.score);
                if first && self.game.is_none() {
                    self.set_screen("results", r.at, json!({}), out);
                }
            }
        }
        // The screen is done when no digits have been read for two seconds.
        // (And never before an end that is still waiting to be sent: the
        // game's end must be told before its results.)
        if self.set.first_at().is_none() && self.results.as_ref().map_or(false, |e| r.at - e.1 > self.settings.results_gap) {
            self.flush_results(out);
        }
    }

    fn flush_results(&mut self, out: &mut Vec<Observation>) {
        let Some((first, last, votes)) = self.results.take() else { return };
        let total: u32 = votes.values().map(|v| v.0).sum();
        let ((players, places), (n, score)) =
            votes.into_iter().max_by(|a, b| a.1 .0.cmp(&b.1 .0).then(a.0.cmp(&b.0))).unwrap();
        // One frame alone is not believed, unless few frames are all there
        // will be and it read very clearly.
        if n < 2 && !self.settings.results_single_min.map_or(false, |min| score >= min) {
            return;
        }
        self.results_quiet_until = last + 20.0;
        let panels: Vec<Value> = (0..players).map(|i| json!({ "port": i + 1, "place": places[i] })).collect();
        out.push(obs(
            "results",
            first,
            json!({ "players": panels, "frames": n, "framesRead": total, "score": round(score as f64, 3) }),
        ));
    }
}

/// A `ko`'s data. `stocks` is what the port has left.
fn ko_data(slot: usize, left: u8, percent: Option<u16>) -> Value {
    let mut data = json!({ "port": slot + 1, "stocks": left });
    if let Some(p) = percent {
        data["percent"] = json!(p);
    }
    data
}

/// Each meter's port and stock count, leaving out a count never settled.
fn stock_meters(game: &Game) -> Value {
    let meters: Vec<Value> = game
        .slots
        .iter()
        .enumerate()
        .map(|(i, t)| {
            let mut meter = json!({ "port": i + 1 });
            if let Some(n) = t.stocks {
                meter["stocks"] = json!(n);
            }
            meter
        })
        .collect();
    json!(meters)
}

/// A `hud`'s data. Whatever could not be read is left out: an unknown name
/// or character has no field, never the word "unknown".
fn hud_data(game: &Game, s: &Settings, last: bool) -> Value {
    let meters: Vec<Value> = game
        .slots
        .iter()
        .enumerate()
        .map(|(i, t)| {
            let (name, name_conf) = t.names.result(s.vote_share);
            let (character, character_conf) = t.characters.result(s.vote_share);
            let mut meter = json!({ "port": i + 1 });
            if let Some(colour) = t.colour() {
                meter["colour"] = json!(colour);
            }
            if name != "unknown" {
                meter["name"] = json!(name);
                meter["nameConfidence"] = json!(round(name_conf, 2));
            }
            if character != "unknown" {
                meter["character"] = json!(character);
                meter["characterConfidence"] = json!(round(character_conf, 2));
            }
            if let Some(n) = t.stocks {
                meter["stocks"] = json!(n);
            }
            meter
        })
        .collect();
    json!({ "meters": meters, "final": last, "since": round(game.hud_since, 2) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reader::{HudReading, ResultsReading, SlotReading};

    fn blank(at: f64) -> FrameReading {
        FrameReading { at, hud: None, game_splash: 0.0, go_splash: 0.0, lobby: 0.0, results: None }
    }

    fn guess(label: &str, score: f32) -> Option<Guess> {
        Some(Guess { label: label.into(), score, runner_up: 0.4 })
    }

    /// A two-player HUD frame; names and portraits are read once a second.
    fn hud(at: f64, stocks: [u8; 2]) -> FrameReading {
        let identity = (at * 5.0).round() as i64 % 5 == 0;
        let slot = |colour, stocks, name: &str, character: &str| SlotReading {
            colour: Some(colour),
            stocks: Some(stocks),
            percent: None,
            name: if identity { guess(name, 0.95) } else { None },
            character: if identity { guess(character, 0.9) } else { None },
        };
        FrameReading {
            hud: Some(HudReading {
                players: 2,
                slots: vec![
                    slot(LineColour::Red, stocks[0], "ann", "zelda"),
                    slot(LineColour::Blue, stocks[1], "bob", "r-o-b"),
                ],
            }),
            ..blank(at)
        }
    }

    /// A whole game at five frames a second: HUD from 10 s, "GO!" at 13.6,
    /// port 2 loses stocks at 40, 70 and 100, "GAME!" at 100.4, results from
    /// 109 to 111, lobby after. `spoil` may change any frame.
    fn night(spoil: impl Fn(&mut FrameReading)) -> Vec<Observation> {
        let mut m = Machine::default();
        m.push_sound(SoundHit { name: "countdown".into(), at: 13.62, score: 0.7 });
        let mut out = Vec::new();
        let mut set_sent = false;
        for i in 0..700 {
            let at = i as f64 / 5.0;
            let mut f = if (10.0..102.0).contains(&at) {
                let lost = [40.0, 70.0, 100.0].iter().filter(|&&t| at >= t).count() as u8;
                hud(at, [3, 3 - lost])
            } else {
                blank(at)
            };
            if (13.6..14.4).contains(&at) {
                f.go_splash = 0.9;
            }
            if (100.4..102.0).contains(&at) {
                f.game_splash = 0.9;
            }
            if (109.0..111.0).contains(&at) {
                f.results = Some(ResultsReading { players: 2, places: vec![1, 2], score: 0.8 });
            }
            if at >= 113.0 {
                f.lobby = 0.9;
            }
            if at >= 100.4 && !set_sent {
                set_sent = true;
                m.push_sound(SoundHit { name: "game".into(), at: 100.42, score: 0.9 });
            }
            spoil(&mut f);
            out.extend(m.push_frame(&f));
        }
        out.extend(m.finish());
        out.sort_by(|a, b| a.at.partial_cmp(&b.at).unwrap());
        out
    }

    fn kinds(out: &[Observation]) -> Vec<String> {
        out.iter()
            .map(|o| match o.kind.as_str() {
                "screen" => format!("screen:{}", o.data["state"].as_str().unwrap()),
                k => k.to_string(),
            })
            .collect()
    }

    #[test]
    fn a_clean_game_is_told_in_order() {
        let out = night(|_| {});
        assert_eq!(
            kinds(&out),
            [
                "screen:in-game", "go", "hud", "ko", "ko", "ko", "hud", "game-set", "screen:other",
                "screen:results", "results", "screen:lobby"
            ],
            "{out:#?}"
        );
        let go = &out[1];
        assert_eq!(go.at, 13.62);
        assert_eq!(go.data["sources"], json!(["sound", "picture"]));
        let kos: Vec<(f64, u64, u64)> = out
            .iter()
            .filter(|o| o.kind == "ko")
            .map(|o| (o.at, o.data["port"].as_u64().unwrap(), o.data["stocks"].as_u64().unwrap()))
            .collect();
        assert_eq!(kos, [(40.0, 2, 2), (70.0, 2, 1), (100.0, 2, 0)]);
        let last = out.iter().filter(|o| o.kind == "hud").last().unwrap();
        assert_eq!(last.data["final"], json!(true));
        assert_eq!(last.data["meters"][0]["name"], json!("ann"));
        assert_eq!(last.data["meters"][1]["character"], json!("r-o-b"));
        assert_eq!(last.data["meters"][1]["stocks"], json!(0));
        let set = out.iter().find(|o| o.kind == "game-set").unwrap();
        assert_eq!(set.at, 100.42);
        assert_eq!(set.data["meters"], json!([{"port": 1, "stocks": 3}, {"port": 2, "stocks": 0}]));
        let results = out.iter().find(|o| o.kind == "results").unwrap();
        assert_eq!(results.data["players"], json!([{"port": 1, "place": 1}, {"port": 2, "place": 2}]));
    }

    #[test]
    fn dropouts_and_flickers_change_nothing() {
        let clean = kinds(&night(|_| {}));
        // The HUD vanishes for two seconds mid-game (a zoom), a stock icon is
        // hidden for three frames, and a splash and a results screen each
        // show for one stray frame.
        let noisy = night(|f| {
            if (50.0..52.0).contains(&f.at) {
                f.hud = None;
            }
            if (60.0..60.6).contains(&f.at) {
                if let Some(h) = &mut f.hud {
                    h.slots[0].stocks = Some(1);
                }
            }
            if (f.at - 30.0).abs() < 0.01 {
                f.game_splash = 0.9;
                f.go_splash = 0.9;
            }
            if (f.at - 130.0).abs() < 0.01 {
                f.results = Some(ResultsReading { players: 3, places: vec![2, 1, 3], score: 0.7 });
            }
        });
        assert_eq!(kinds(&noisy), clean, "{noisy:#?}");
    }

    #[test]
    fn weak_and_split_votes_are_unknown() {
        let mut v = Votes::default();
        for i in 0..10 {
            v.add(&Guess { label: if i % 2 == 0 { "a" } else { "b" }.into(), score: 0.9, runner_up: 0.3 }, 0.55, 0.08);
        }
        v.add(&Guess { label: "a".into(), score: 0.9, runner_up: 0.88 }, 0.55, 0.08);
        assert_eq!(v.result(0.6).0, "unknown");
        let mut v = Votes::default();
        for _ in 0..5 {
            v.add(&Guess { label: "a".into(), score: 0.9, runner_up: 0.3 }, 0.55, 0.08);
        }
        assert_eq!(v.result(0.6).0, "a");
    }

    #[test]
    fn sound_alone_still_reports() {
        let mut m = Machine::default();
        m.push_sound(SoundHit { name: "countdown".into(), at: 5.0, score: 0.6 });
        let mut out = Vec::new();
        for i in 0..60 {
            out.extend(m.push_frame(&blank(i as f64 / 5.0)));
        }
        out.extend(m.finish());
        assert_eq!(kinds(&out), ["go"]);
        assert_eq!(out[0].data["sources"], json!(["sound"]));
    }

    #[test]
    fn at_one_picture_a_second_one_clear_splash_is_enough_and_one_faint_one_is_not() {
        let run = |score: f32| {
            let mut m = Machine::new(Settings::for_rate(1.0));
            let mut out = Vec::new();
            for i in 0..40 {
                let mut f = blank(i as f64);
                if i == 12 {
                    f.go_splash = score;
                    f.game_splash = score;
                }
                out.extend(m.push_frame(&f));
            }
            out.extend(m.finish());
            out
        };
        let clear = run(0.8);
        assert_eq!(kinds(&clear), ["go", "game-set"], "{clear:#?}");
        assert_eq!(clear[0].data["sources"], json!(["picture"]));
        assert_eq!(kinds(&run(0.6)), Vec::<String>::new());
        // At five pictures a second, one frame is never enough.
        let mut m = Machine::default();
        let mut out = Vec::new();
        for i in 0..200 {
            let mut f = blank(i as f64 / 5.0);
            if i == 60 {
                f.go_splash = 0.95;
            }
            out.extend(m.push_frame(&f));
        }
        out.extend(m.finish());
        assert!(out.is_empty(), "{out:#?}");
    }
}
