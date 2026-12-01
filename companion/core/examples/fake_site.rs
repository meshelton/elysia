//! A stand-in for the site, for trying the companion against a real OBS
//! with no server: the companion routes of the contract plus a WHIP
//! endpoint that notes what OBS sends. Used by `docker/run.sh`.
//!
//! ```text
//! fake_site PORT [--whip URL --key STREAM_KEY]
//! ```
//!
//! Prints the link to open, then one line per thing that happens. With
//! `--whip` and `--key`, the feed points OBS at that address (a real media
//! server) with that key, instead of at this program's own endpoint. Type
//! `end` and Enter to end the night.

use companion_core::testkit::FakeSite;
use std::io::BufRead;
use std::time::Duration;

fn main() {
    let mut args = std::env::args().skip(1);
    let port: u16 = args.next().and_then(|p| p.parse().ok()).expect("usage: fake_site PORT [--whip URL --key STREAM_KEY]");
    let site = FakeSite::start_on(port);
    while let Some(arg) = args.next() {
        let value = args.next().unwrap_or_else(|| panic!("{arg} needs a value"));
        match arg.as_str() {
            "--whip" => site.set_whip_url(&value),
            "--key" => site.set_stream_key(&value),
            other => panic!("unknown argument {other}"),
        }
    }
    println!("link: {}", site.link());

    let ending = site.clone();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            if line.trim() == "end" {
                ending.end_the_night();
                println!("site: the night is over");
            }
        }
    });

    let mut before = site.state();
    loop {
        std::thread::sleep(Duration::from_millis(200));
        let now = site.state();
        if now.claims > before.claims {
            println!("site: code traded in for a feed");
        }
        if now.status_checks > before.status_checks && before.status_checks == 0 {
            println!("site: the companion asked whether the night is still on");
        }
        if now.deletes > before.deletes {
            println!("site: the companion ended the feed (DELETE)");
        }
        for offer in &now.offers[before.offers.len()..] {
            println!(
                "whip: SDP offer received, {} bytes, content type {}, bearer token {}, H.264 {}, Opus {}",
                offer.bytes,
                offer.content_type,
                if offer.right_key { "is the stream key" } else { "WRONG" },
                if offer.has_h264 { "offered" } else { "missing" },
                if offer.has_opus { "offered" } else { "missing" },
            );
        }
        if now.whip_deletes > before.whip_deletes {
            println!("whip: OBS closed the session (DELETE)");
        }
        before = now;
    }
}
