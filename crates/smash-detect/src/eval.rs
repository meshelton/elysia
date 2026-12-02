//! Comparing a night's observations with what is known about that night:
//! the old site's `session.json` (game times from its sound detector, and
//! for some games the players, characters and winner entered by people) and
//! a file of what was read off the screen by eye (`eval/*.eyes.json`).

use crate::machine::Observation;
use serde_json::Value;
use std::fmt::Write;

/// A game as pieced together from the observations.
#[derive(Clone, Debug, Default)]
pub struct DetectedGame {
    pub hud_since: Option<f64>,
    pub go: Option<f64>,
    pub go_sources: Vec<String>,
    pub go_picture_at: Option<f64>,
    pub go_sound_score: Option<f64>,
    pub set: Option<f64>,
    pub set_sources: Vec<String>,
    pub set_picture_at: Option<f64>,
    pub set_sound_score: Option<f64>,
    /// The one port with stocks left at "GAME!", going by the `game-set`'s meters.
    pub last_standing_port: Option<u64>,
    /// The last `hud` observation of the game.
    pub hud: Option<Value>,
    pub results: Option<Value>,
    /// (time, port, stocks left)
    pub kos: Vec<(f64, u64, u64)>,
}

impl DetectedGame {
    pub fn players(&self) -> Option<u64> {
        self.hud.as_ref().and_then(|h| h["meters"].as_array()).map(|m| m.len() as u64)
    }
    pub fn port(&self, i: usize) -> Option<(&str, &str)> {
        let p = self.hud.as_ref()?.get("meters")?.get(i)?;
        // A label that could not be read is left out of the observation.
        Some((p["name"].as_str().unwrap_or("unknown"), p["character"].as_str().unwrap_or("unknown")))
    }
    pub fn winner_port(&self) -> Option<u64> {
        let first: Vec<u64> = self.places()?.iter().enumerate().filter(|(_, p)| **p == 1).map(|(i, _)| i as u64 + 1).collect();
        if first.len() == 1 { Some(first[0]) } else { None }
    }
    /// The results screen's placements, in port order.
    pub fn places(&self) -> Option<Vec<u64>> {
        let players = self.results.as_ref()?.get("players")?.as_array()?;
        Some(players.iter().filter_map(|p| p["place"].as_u64()).collect())
    }
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().map_or(Vec::new(), |a| a.iter().filter_map(|s| s.as_str().map(String::from)).collect())
}

/// Group observations (in time order) into games. A game opens with the HUD
/// (`screen` = game) or, failing that, with a `go`; it closes with a
/// `game-set` or when the screen leaves the game. Results belong to the game
/// that closed before them.
pub fn games(observations: &[Observation]) -> Vec<DetectedGame> {
    let mut sorted: Vec<&Observation> = observations.iter().collect();
    sorted.sort_by(|a, b| a.at.partial_cmp(&b.at).unwrap());
    let mut done: Vec<DetectedGame> = Vec::new();
    let mut open: Option<DetectedGame> = None;
    for o in sorted {
        match o.kind.as_str() {
            "screen" if o.data["state"] == "in-game" => {
                if let Some(g) = open.take() {
                    done.push(g);
                }
                open = Some(DetectedGame { hud_since: Some(o.at), ..Default::default() });
            }
            "screen" => {
                if let Some(g) = open.take() {
                    done.push(g);
                }
            }
            "go" => {
                if open.as_ref().map_or(true, |g| g.go.is_some()) {
                    if let Some(g) = open.take() {
                        done.push(g);
                    }
                    open = Some(DetectedGame::default());
                }
                let g = open.as_mut().unwrap();
                g.go = Some(o.at);
                g.go_sources = strings(&o.data["sources"]);
                g.go_picture_at = o.data["pictureAt"].as_f64();
                g.go_sound_score = o.data["soundScore"].as_f64();
            }
            "hud" => {
                if let Some(g) = open.as_mut() {
                    g.hud = Some(o.data.clone());
                }
            }
            "ko" => {
                if let Some(g) = open.as_mut() {
                    g.kos.push((o.at, o.data["port"].as_u64().unwrap_or(0), o.data["stocks"].as_u64().unwrap_or(0)));
                }
            }
            "game-set" => {
                let mut g = open.take().unwrap_or_default();
                g.set = Some(o.at);
                g.set_sources = strings(&o.data["sources"]);
                g.set_picture_at = o.data["pictureAt"].as_f64();
                g.set_sound_score = o.data["soundScore"].as_f64();
                g.last_standing_port = last_standing(&o.data["meters"]);
                done.push(g);
            }
            "results" => {
                // The game that ended most recently, if within a minute.
                let target = match open.as_mut() {
                    Some(g) if g.set.is_some() => Some(g),
                    _ => done.last_mut(),
                };
                if let Some(g) = target {
                    let end = g.set.or(g.hud_since).unwrap_or(f64::MIN);
                    if o.at - end < 60.0 && g.results.is_none() {
                        g.results = Some(o.data.clone());
                    }
                }
            }
            _ => {}
        }
    }
    if let Some(g) = open.take() {
        done.push(g);
    }
    done
}

/// The one port with stocks left, when every meter's count is known.
fn last_standing(meters: &Value) -> Option<u64> {
    let meters = meters.as_array()?;
    if meters.iter().any(|m| m["stocks"].as_u64().is_none()) {
        return None;
    }
    let alive: Vec<u64> = meters.iter().filter(|m| m["stocks"].as_u64() != Some(0)).filter_map(|m| m["port"].as_u64()).collect();
    if alive.len() == 1 { Some(alive[0]) } else { None }
}

/// A character's id, by the Smash module's rule (`slug` in
/// packages/modules/smash/src/names.ts): lower case, with one dash for each
/// run of anything that is not a letter or a digit. "Mr. Game & Watch" ->
/// "mr-game-watch", "R.O.B." -> "r-o-b", "King K. Rool" -> "king-k-rool".
pub fn slug(name: &str) -> String {
    let mut out = String::new();
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    out.trim_end_matches('-').to_string()
}

/// The old site's "start" marker sits this long before the "GO!" call (the
/// measured median on the night of 2026-11-30). Its "end" marker is about a
/// second before the "GAME!" call, but not steadily: see the report.
pub const SESSION_START_TO_GO: f64 = 3.57;

fn stats(values: &[f64]) -> String {
    if values.is_empty() {
        return "none".into();
    }
    let mut v = values.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let mean = v.iter().sum::<f64>() / v.len() as f64;
    format!(
        "n={} median {:+.2} mean {:+.2} min {:+.2} max {:+.2}",
        v.len(),
        v[v.len() / 2],
        mean,
        v[0],
        v[v.len() - 1]
    )
}

/// The counts a test can assert on.
#[derive(Debug, Default)]
pub struct Summary {
    pub session_games: usize,
    pub found: usize,
    pub extra: usize,
    pub players_right: usize,
    pub names_right: usize,
    pub names_total: usize,
    pub characters_right: usize,
    pub characters_total: usize,
    pub winners_right: usize,
    pub winners_total: usize,
}

/// Compare and write the report. `eyes` may be `Value::Null`.
pub fn report(observations: &[Observation], session: &Value, eyes: &Value) -> (String, Summary) {
    let mut out = String::new();
    let mut sum = Summary::default();
    let detected = games(observations);
    let empty = Vec::new();
    let listed = session["games"].as_array().unwrap_or(&empty);
    sum.session_games = listed.len();

    // Match every listed game with the detected game whose "GO!" (or HUD
    // start) is nearest its start marker, within ten seconds.
    let mut used = vec![false; detected.len()];
    let mut pairs: Vec<Option<usize>> = Vec::new();
    for g in listed {
        let want = g["start"].as_f64().unwrap_or(0.0) + SESSION_START_TO_GO;
        let best = detected
            .iter()
            .enumerate()
            .filter(|(i, _)| !used[*i])
            .filter_map(|(i, d)| d.go.or(d.hud_since.map(|h| h + 3.6)).map(|t| (i, (t - want).abs())))
            .filter(|(_, diff)| *diff < 10.0)
            .min_by(|a, b| a.1.partial_cmp(&b.1).unwrap());
        if let Some((i, _)) = best {
            used[i] = true;
        }
        pairs.push(best.map(|b| b.0));
    }
    sum.found = pairs.iter().filter(|p| p.is_some()).count();
    sum.extra = used.iter().filter(|u| !**u).count();

    let _ = writeln!(out, "GAMES: {} of {} listed games found, {} detected games not in the list", sum.found, listed.len(), sum.extra);
    for (i, d) in detected.iter().enumerate() {
        if !used[i] {
            let _ = writeln!(out, "  not in the list: hud {:?} go {:?} game-set {:?}", d.hud_since, d.go, d.set);
        }
    }

    let (mut start_diff, mut end_diff, mut go_pic, mut set_pic) = (vec![], vec![], vec![], vec![]);
    let (mut go_both, mut go_sound, mut go_picture, mut set_both, mut set_sound, mut set_picture, mut no_go, mut no_set) =
        (0, 0, 0, 0, 0, 0, 0, 0);
    let eye_games = eyes["games"].as_array();
    let name_games: Vec<u64> = eyes["name_template_games"].as_array().map_or(vec![], |a| a.iter().filter_map(|v| v.as_u64()).collect());
    let (mut modes_right, mut modes_total) = (0, 0);
    let (mut eye_names, mut eye_names_held) = ((0, 0), (0, 0));
    let (mut eye_chars_seen, mut eye_chars_held, mut eye_chars_unknown) = ((0, 0), (0, 0), 0);
    let (mut last_right, mut last_wrong, mut last_none) = (0, 0, 0);
    let (mut places_seen, mut places_held, mut places_false) = ((0, 0), (0, 0), 0);
    let (mut ko_fit, mut ko_total) = (0, 0);
    // Sound matches, split by whether the game was one the references were
    // learned from: [learned-from, other] x [countdown, "GAME!"].
    let sound_games: Vec<u64> = eyes["sound_template_games"].as_array().map_or(vec![], |a| a.iter().filter_map(|v| v.as_u64()).collect());
    let mut sound_scores: [[Vec<f64>; 2]; 2] = Default::default();
    let mut sound_listed = [0usize; 2];
    let mut lines = String::new();

    for (n, g) in listed.iter().enumerate() {
        let Some(d) = pairs[n].map(|i| &detected[i]) else {
            let _ = writeln!(lines, "  game {:2}: NOT FOUND (listed {:.1}..{:.1})", n + 1, g["start"].as_f64().unwrap_or(0.0), g["end"].as_f64().unwrap_or(0.0));
            continue;
        };
        match d.go {
            Some(go) => {
                start_diff.push(go - g["start"].as_f64().unwrap_or(0.0));
                match (d.go_sources.iter().any(|s| s == "sound"), d.go_sources.iter().any(|s| s == "picture")) {
                    (true, true) => go_both += 1,
                    (true, false) => go_sound += 1,
                    _ => go_picture += 1,
                }
                if let (Some(p), true) = (d.go_picture_at, d.go_sources.iter().any(|s| s == "sound")) {
                    go_pic.push(p - go);
                }
            }
            None => no_go += 1,
        }
        match d.set {
            Some(set) => {
                end_diff.push(set - g["end"].as_f64().unwrap_or(0.0));
                match (d.set_sources.iter().any(|s| s == "sound"), d.set_sources.iter().any(|s| s == "picture")) {
                    (true, true) => set_both += 1,
                    (true, false) => set_sound += 1,
                    _ => set_picture += 1,
                }
                if let (Some(p), true) = (d.set_picture_at, d.set_sources.iter().any(|s| s == "sound")) {
                    set_pic.push(p - set);
                }
            }
            None => no_set += 1,
        }
        let learned_from = sound_games.contains(&(n as u64));
        sound_listed[if learned_from { 0 } else { 1 }] += 1;
        if let Some(s) = d.go_sound_score {
            sound_scores[if learned_from { 0 } else { 1 }][0].push(s);
        }
        if let Some(s) = d.set_sound_score {
            sound_scores[if learned_from { 0 } else { 1 }][1].push(s);
        }

        let mode = match d.players() {
            Some(2) => "1v1",
            Some(_) => "ffa",
            None => "?",
        };
        let mut notes: Vec<String> = Vec::new();
        if g["mode"].as_str() != Some(mode) {
            notes.push(format!("list says {}", g["mode"].as_str().unwrap_or("?")));
        }

        // Against the people-entered labels (players are listed in no
        // particular order there, so compare as name -> character).
        let labelled = g["players"].as_array().filter(|p| !p.is_empty());
        if let Some(players) = labelled {
            if d.players() == Some(players.len() as u64) {
                sum.players_right += 1;
            }
            for p in players {
                let (name, character) = (p["name"].as_str().unwrap_or(""), slug(p["character"].as_str().unwrap_or("")));
                let port = (0..4).filter_map(|i| d.port(i)).find(|(n, _)| *n == name);
                sum.names_total += 1;
                sum.characters_total += 1;
                match port {
                    Some((_, c)) => {
                        sum.names_right += 1;
                        if c == character {
                            sum.characters_right += 1;
                        } else {
                            notes.push(format!("{name}: read {c}, labelled {character}"));
                        }
                    }
                    None => notes.push(format!("{name} not read")),
                }
            }
            if let Some(w) = g["winner"]["player"].as_u64() {
                sum.winners_total += 1;
                let name = players[w as usize]["name"].as_str().unwrap_or("");
                let by_results = d.winner_port().and_then(|p| d.port(p as usize - 1)).map(|p| p.0);
                if by_results == Some(name) {
                    sum.winners_right += 1;
                } else {
                    notes.push(format!("winner: results say {by_results:?}, labelled {name}"));
                }
            }
        }

        // Against what was read off the versus screens by eye.
        if let Some(eye) = eye_games.and_then(|e| e.get(n)).and_then(|e| e["ports"].as_array()) {
            modes_total += 1;
            if d.players() == Some(eye.len() as u64) {
                modes_right += 1;
            } else {
                notes.push(format!("eye: {} players, read {:?}", eye.len(), d.players()));
            }
            for (i, port) in eye.iter().enumerate() {
                let (name, character) = (port[0].as_str().unwrap_or(""), port[1].as_str().unwrap_or(""));
                let read = d.port(i).unwrap_or(("-", "-"));
                let name_held = !name_games.contains(&(n as u64));
                let tally = if name_held { &mut eye_names_held } else { &mut eye_names };
                tally.1 += 1;
                if read.0 == name {
                    tally.0 += 1;
                } else {
                    notes.push(format!("port {}: name read {}, eye {}", i + 1, read.0, name));
                }
                let seen = eyes["character_template_games"][character].as_array().map_or(false, |a| a.iter().any(|v| v.as_u64() == Some(n as u64)));
                let tally = if seen { &mut eye_chars_seen } else { &mut eye_chars_held };
                tally.1 += 1;
                if read.1 == character {
                    tally.0 += 1;
                } else {
                    if read.1 == "unknown" {
                        eye_chars_unknown += 1;
                    }
                    notes.push(format!("port {}: character read {}, eye {}", i + 1, read.1, character));
                }
            }
            // The results screen's digits, where the screen was shown.
            let eye_places: Vec<u64> = eye_games.unwrap()[n]["places"].as_array().map_or(vec![], |a| a.iter().filter_map(|v| v.as_u64()).collect());
            let read_places: Option<Vec<u64>> = d.places();
            if eye_games.unwrap()[n]["results_shown"] == true {
                let cut_from = eyes["place_template_games"].as_array().map_or(false, |a| a.iter().any(|v| v.as_u64() == Some(n as u64)));
                let tally = if cut_from { &mut places_seen } else { &mut places_held };
                tally.1 += 1;
                if read_places.as_ref() == Some(&eye_places) {
                    tally.0 += 1;
                } else {
                    notes.push(format!("places read {read_places:?}, eye {eye_places:?}"));
                }
            } else if read_places.is_some() {
                places_false += 1;
                notes.push("results read where none were shown".to_string());
            }
            // The stock bookkeeping against the winner: every loser lost
            // three stocks, the winner at most two (the night's rule).
            if !eye_places.is_empty() {
                let winner = eye_places.iter().position(|p| *p == 1).map(|i| i as u64 + 1);
                let fits = (0..eye.len() as u64).all(|i| {
                    let lost = d.kos.iter().filter(|k| k.1 == i + 1).count();
                    if Some(i + 1) == winner { lost <= 2 } else { lost == 3 }
                });
                ko_total += 1;
                if fits {
                    ko_fit += 1;
                } else {
                    let per_port: Vec<usize> = (0..eye.len() as u64).map(|i| d.kos.iter().filter(|k| k.1 == i + 1).count()).collect();
                    notes.push(format!("KOs per port {per_port:?} do not fit winner port {winner:?}"));
                }
                match d.last_standing_port {
                    l if l == winner => last_right += 1,
                    Some(l) => {
                        last_wrong += 1;
                        notes.push(format!("last standing port {l}, winner {winner:?}"));
                    }
                    None => last_none += 1,
                }
            }
        }

        let ports: Vec<String> = (0..4).filter_map(|i| d.port(i)).map(|(n, c)| format!("{n}/{c}")).collect();
        let _ = writeln!(
            lines,
            "  game {:2}: go {:8.2} ({}) set {:8.2} ({}) {} [{}] kos {} places {} {}",
            n + 1,
            d.go.unwrap_or(f64::NAN),
            d.go_sources.join("+"),
            d.set.unwrap_or(f64::NAN),
            d.set_sources.join("+"),
            mode,
            ports.join(", "),
            d.kos.len(),
            d.places().map_or("-".to_string(), |p| format!("{p:?}")),
            if notes.is_empty() { String::new() } else { format!("<< {}", notes.join("; ")) }
        );
    }

    let _ = writeln!(out, "START: \"go\" minus the list's start marker: {}", stats(&start_diff));
    let _ = writeln!(out, "       by sound and picture {go_both}, sound only {go_sound}, picture only {go_picture}, missing {no_go}");
    let _ = writeln!(out, "       picture's time minus sound's: {}", stats(&go_pic));
    let _ = writeln!(out, "END:   \"game-set\" minus the list's end marker: {}", stats(&end_diff));
    let _ = writeln!(out, "       by sound and picture {set_both}, sound only {set_sound}, picture only {set_picture}, missing {no_set}");
    let _ = writeln!(out, "       picture's time minus sound's: {}", stats(&set_pic));
    if !sound_games.is_empty() {
        let low = |v: &Vec<f64>| v.iter().cloned().fold(f64::NAN, f64::min);
        for (i, what) in ["games the sound references were learned from", "other games"].iter().enumerate() {
            let _ = writeln!(
                out,
                "SOUND, {what}: countdown heard {}/{} (weakest match {:.2}), \"GAME!\" heard {}/{} (weakest {:.2})",
                sound_scores[i][0].len(), sound_listed[i], low(&sound_scores[i][0]),
                sound_scores[i][1].len(), sound_listed[i], low(&sound_scores[i][1])
            );
        }
    }
    let _ = writeln!(out, "LABELLED BY PEOPLE ({} games with players, {} with a winner):", listed.iter().filter(|g| g["players"].as_array().map_or(false, |p| !p.is_empty())).count(), sum.winners_total);
    let _ = writeln!(out, "       player count right in {} games; names {}/{}; characters {}/{}; winner (results screen) {}/{}",
        sum.players_right, sum.names_right, sum.names_total, sum.characters_right, sum.characters_total, sum.winners_right, sum.winners_total);
    if eye_games.is_some() {
        let _ = writeln!(out, "READ BY EYE (all {} games, from the versus screens):", modes_total);
        let _ = writeln!(out, "       player count {modes_right}/{modes_total}");
        let _ = writeln!(out, "       names: games the name templates were cut from {}/{}, other games {}/{}", eye_names.0, eye_names.1, eye_names_held.0, eye_names_held.1);
        let _ = writeln!(out, "       characters: games a template was cut from {}/{}, other games {}/{} ({} of the misses were \"unknown\")",
            eye_chars_seen.0, eye_chars_seen.1, eye_chars_held.0, eye_chars_held.1, eye_chars_unknown);
        let _ = writeln!(out, "       results placements: games a digit template was cut from {}/{}, other games {}/{}; read where no results were shown: {places_false}",
            places_seen.0, places_seen.1, places_held.0, places_held.1);
        let _ = writeln!(out, "       KO list fits the outcome (3 per loser, at most 2 for the winner): {ko_fit}/{ko_total}");
        let _ = writeln!(out, "       last player standing (by stock count) is the winner: {last_right}/{ko_total}, somebody else {last_wrong}, undecided {last_none}");
    }
    let _ = writeln!(out, "PER GAME:");
    out.push_str(&lines);
    (out, sum)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn o(kind: &str, at: f64, data: Value) -> Observation {
        Observation { kind: kind.into(), at, data }
    }

    #[test]
    fn slugs() {
        assert_eq!(slug("Mr. Game & Watch"), "mr-game-watch");
        assert_eq!(slug("R.O.B."), "r-o-b");
        assert_eq!(slug("King K. Rool"), "king-k-rool");
        assert_eq!(slug("Zero Suit Samus"), "zero-suit-samus");
    }

    #[test]
    fn observations_group_into_games_and_compare() {
        let ports = json!([
            {"port": 1, "name": "ann", "character": "zelda"},
            {"port": 2, "name": "bob", "character": "r-o-b"}
        ]);
        let observations = vec![
            o("screen", 96.0, json!({"state": "in-game", "players": 2})),
            o("go", 103.6, json!({"sources": ["sound", "picture"], "pictureAt": 103.6})),
            o("ko", 150.0, json!({"port": 2, "stocks": 2})),
            o("hud", 200.0, json!({"final": true, "meters": ports})),
            o("game-set", 201.0, json!({"sources": ["sound"], "meters": [{"port": 1, "stocks": 3}, {"port": 2, "stocks": 0}]})),
            o("screen", 201.0, json!({"state": "other"})),
            o("results", 210.0, json!({"players": [{"port": 1, "place": 1}, {"port": 2, "place": 2}]})),
        ];
        let found = games(&observations);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kos.len(), 1);
        assert_eq!(found[0].winner_port(), Some(1));

        let session = json!({"games": [{
            "start": 100.0, "end": 200.0, "mode": "1v1",
            "players": [{"name": "bob", "character": "R.O.B."}, {"name": "ann", "character": "Zelda"}],
            "winner": {"player": 1}
        }]});
        let (text, sum) = report(&observations, &session, &Value::Null);
        assert_eq!((sum.found, sum.extra), (1, 0), "{text}");
        assert_eq!((sum.names_right, sum.characters_right, sum.winners_right), (2, 2, 1), "{text}");
    }
}
