//! Comparing the readings of the same stretch of footage at two picture and
//! sound qualities: frame by frame for the raw readings, and event by event
//! for the observations the machine makes of them.

use crate::machine::{Observation, Settings};
use crate::pipeline::{observe, Line};
use crate::reader::FrameReading;
use std::collections::HashMap;
use std::fmt::Write;

fn share(part: usize, whole: usize) -> String {
    if whole == 0 {
        "none".to_string()
    } else {
        format!("{part}/{whole} ({:.1}%)", 100.0 * part as f64 / whole as f64)
    }
}

fn mean(values: &[f32]) -> f32 {
    if values.is_empty() {
        f32::NAN
    } else {
        values.iter().sum::<f32>() / values.len() as f32
    }
}

/// The parts of an observation that should not change with quality.
fn essence(o: &Observation) -> Option<String> {
    let d = &o.data;
    match o.kind.as_str() {
        "go" | "game-set" => Some(o.kind.clone()),
        "ko" => Some(format!("ko port {} left {}", d["port"], d["stocks_left"])),
        "results" => Some(format!("results {}", d["places"])),
        "hud" if d["final"] == true => {
            let ports: Vec<String> = d["ports"]
                .as_array()
                .map_or(Vec::new(), |p| p.iter().map(|p| format!("{}/{}", p["name"].as_str().unwrap_or("?"), p["character"].as_str().unwrap_or("?"))).collect());
            Some(format!("players {}", ports.join(" ")))
        }
        _ => None,
    }
}

/// Compare `other` (whose times are `shift` seconds behind `base`'s, because
/// it was cut out of the recording) with `base`.
pub fn compare(base: &[Line], other: &[Line], shift: f64) -> String {
    let mut out = String::new();
    let s = Settings::default();
    let key = |at: f64| (at * 5.0).round() as i64;
    let frames = |lines: &[Line], shift: f64| -> HashMap<i64, FrameReading> {
        lines
            .iter()
            .filter_map(|l| match l {
                Line::Frame(f) => Some((key(f.at + shift), f.clone())),
                _ => None,
            })
            .collect()
    };
    let (a, b) = (frames(base, 0.0), frames(other, shift));

    let (mut hud_base, mut hud_kept, mut hud_new) = (0, 0, 0);
    let (mut stock_both, mut stock_same, mut stock_base) = (0, 0, 0);
    let (mut name_base, mut name_same, mut name_wrong) = (0, 0, 0);
    let (mut char_base, mut char_same, mut char_wrong) = (0, 0, 0);
    let (mut name_scores, mut char_scores) = ((vec![], vec![]), (vec![], vec![]));
    let (mut pct_base, mut pct_same, mut pct_other, mut pct_none) = (0, 0, 0, 0);
    let (mut res_base, mut res_same, mut res_other) = (0, 0, 0);
    let (mut go_scores, mut game_scores, mut place_scores) = ((vec![], vec![]), (vec![], vec![]), (vec![], vec![]));
    for (k, fa) in &a {
        let Some(fb) = b.get(k) else { continue };
        if fa.go_splash >= s.go_min {
            go_scores.0.push(fa.go_splash);
            go_scores.1.push(fb.go_splash);
        }
        if fa.game_splash >= s.game_min {
            game_scores.0.push(fa.game_splash);
            game_scores.1.push(fb.game_splash);
        }
        if let Some(ra) = &fa.results {
            res_base += 1;
            place_scores.0.push(ra.score);
            match &fb.results {
                Some(rb) if rb.places == ra.places => {
                    res_same += 1;
                    place_scores.1.push(rb.score);
                }
                Some(_) => res_other += 1,
                None => {}
            }
        }
        match (&fa.hud, &fb.hud) {
            (Some(ha), Some(hb)) if ha.players == hb.players => {
                hud_base += 1;
                hud_kept += 1;
                for (sa, sb) in ha.slots.iter().zip(&hb.slots) {
                    if let Some(ca) = sa.stocks {
                        stock_base += 1;
                        if let Some(cb) = sb.stocks {
                            stock_both += 1;
                            if ca == cb {
                                stock_same += 1;
                            }
                        }
                    }
                    // A reading "counts" when it would be a vote in the machine.
                    let votes = |g: &crate::hud::Guess, min: f32, margin: f32| g.score >= min && g.score - g.runner_up >= margin;
                    if let (Some(ga), Some(gb)) = (&sa.name, &sb.name) {
                        if votes(ga, s.name_min, s.name_margin) {
                            name_base += 1;
                            name_scores.0.push(ga.score);
                            name_scores.1.push(gb.score);
                            if votes(gb, s.name_min, s.name_margin) {
                                if gb.label == ga.label {
                                    name_same += 1;
                                } else {
                                    name_wrong += 1;
                                }
                            }
                        }
                    }
                    if let (Some(ga), Some(gb)) = (&sa.character, &sb.character) {
                        if votes(ga, s.character_min, s.character_margin) {
                            char_base += 1;
                            char_scores.0.push(ga.score);
                            char_scores.1.push(gb.score);
                            if votes(gb, s.character_min, s.character_margin) {
                                if gb.label == ga.label {
                                    char_same += 1;
                                } else {
                                    char_wrong += 1;
                                }
                            }
                        }
                    }
                    if let Some(pa) = &sa.percent {
                        pct_base += 1;
                        match &sb.percent {
                            Some(pb) if pb.value == pa.value => pct_same += 1,
                            Some(_) => pct_other += 1,
                            None => pct_none += 1,
                        }
                    }
                }
            }
            (Some(_), _) => hud_base += 1,
            (None, Some(_)) => hud_new += 1,
            (None, None) => {}
        }
    }
    let _ = writeln!(out, "frame by frame (the original's readings as the reference):");
    let _ = writeln!(out, "  HUD seen where the original saw it: {}; seen where it did not: {hud_new}", share(hud_kept, hud_base));
    let _ = writeln!(out, "  stock count: read {}, same count {}", share(stock_both, stock_base), share(stock_same, stock_both));
    let _ = writeln!(out, "  name: same {}, a different name {name_wrong}; mean match {:.2} -> {:.2}", share(name_same, name_base), mean(&name_scores.0), mean(&name_scores.1));
    let _ = writeln!(out, "  character: same {}, a different character {char_wrong}; mean match {:.2} -> {:.2}", share(char_same, char_base), mean(&char_scores.0), mean(&char_scores.1));
    let _ = writeln!(out, "  damage number: same {}, a different number {pct_other}, not read {pct_none}", share(pct_same, pct_base));
    let _ = writeln!(out, "  splashes: \"GO!\" mean match {:.2} -> {:.2}, \"GAME!\" {:.2} -> {:.2}", mean(&go_scores.0), mean(&go_scores.1), mean(&game_scores.0), mean(&game_scores.1));
    let _ = writeln!(out, "  results digits: same placements {}, different {res_other}; mean match {:.2} -> {:.2}", share(res_same, res_base), mean(&place_scores.0), mean(&place_scores.1));

    let sounds = |lines: &[Line], shift: f64| -> Vec<(String, f64, f32)> {
        lines
            .iter()
            .filter_map(|l| match l {
                Line::Sound(h) => Some((h.name.clone(), h.at + shift, h.score)),
                _ => None,
            })
            .collect()
    };
    let (sa, sb) = (sounds(base, 0.0), sounds(other, shift));
    let _ = writeln!(out, "sound:");
    for (name, at, score) in &sa {
        match sb.iter().find(|h| h.0 == *name && (h.1 - at).abs() < 0.5) {
            Some(h) => {
                let _ = writeln!(out, "  {name} at {at:.2}: match {score:.2} -> {:.2}, time {:+.2} s", h.2, h.1 - at);
            }
            None => {
                let _ = writeln!(out, "  {name} at {at:.2}: match {score:.2} -> NOT HEARD");
            }
        }
    }
    for (name, at, score) in &sb {
        if !sa.iter().any(|h| h.0 == *name && (h.1 - at).abs() < 0.5) {
            let _ = writeln!(out, "  {name} at {at:.2}: heard only in the re-encode (match {score:.2})");
        }
    }

    // The observations: what the rest of the system would be told.
    let shifted: Vec<Line> = other
        .iter()
        .map(|l| match l {
            Line::Sound(h) => Line::Sound(crate::sound::SoundHit { at: h.at + shift, ..h.clone() }),
            Line::Frame(f) => Line::Frame(FrameReading { at: f.at + shift, ..f.clone() }),
        })
        .collect();
    let (oa, ob) = (observe(base), observe(&shifted));
    let list = |o: &[Observation]| -> Vec<(f64, String)> { o.iter().filter_map(|o| essence(o).map(|e| (o.at, e))).collect() };
    let (ea, eb) = (list(&oa), list(&ob));
    let _ = writeln!(out, "observations:");
    let mut used = vec![false; eb.len()];
    let (mut same, mut missing) = (0, 0);
    for (at, e) in &ea {
        // "players" lines carry the game's votes; they need not be at the same instant.
        let window = if e.starts_with("ko") { 2.0 } else { 3.0 };
        match (0..eb.len()).find(|&i| !used[i] && eb[i].1 == *e && (eb[i].0 - at).abs() <= window) {
            Some(i) => {
                used[i] = true;
                same += 1;
            }
            None => {
                missing += 1;
                let _ = writeln!(out, "  only in the original: {at:.1} {e}");
            }
        }
    }
    for (i, (at, e)) in eb.iter().enumerate() {
        if !used[i] {
            let _ = writeln!(out, "  only in the re-encode: {at:.1} {e}");
        }
    }
    let _ = writeln!(out, "  starts, ends, KOs, players and results: {same} the same, {missing} lost, {} new", used.iter().filter(|u| !**u).count());
    let pct = |o: &[Observation]| -> Vec<(f64, u64, u64)> {
        o.iter().filter(|o| o.kind == "percent").map(|o| (o.at, o.data["port"].as_u64().unwrap_or(0), o.data["percent"].as_u64().unwrap_or(0))).collect()
    };
    let (pa, pb) = (pct(&oa), pct(&ob));
    let kept = pa.iter().filter(|a| pb.iter().any(|b| b.1 == a.1 && b.2 == a.2 && (b.0 - a.0).abs() <= 1.5)).count();
    let extra = pb.iter().filter(|b| !pa.iter().any(|a| b.1 == a.1 && b.2 == a.2 && (b.0 - a.0).abs() <= 1.5)).count();
    let _ = writeln!(out, "  damage numbers reported: {} of the original's also in the re-encode, {extra} only in the re-encode", share(kept, pa.len()));
    out
}
