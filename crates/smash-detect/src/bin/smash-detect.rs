//! `smash-detect <recording>`: print what happened in a recording as JSON
//! lines. Run with `--help` for the options and the tools.

use smash_detect::args::Args;
use smash_detect::data::{self, Data};
use smash_detect::decode::{audio_fingerprint, AudioSamples, Picture, Span, VideoFrames};
use smash_detect::live;
use smash_detect::image::{Frame, FRAME_H, FRAME_W};
use smash_detect::reader::Reader;
use smash_detect::hud::LineColour;
use smash_detect::layout;
use smash_detect::machine::Observation;
use smash_detect::machine::Settings;
use smash_detect::pipeline::{load_readings, observe_with, rate_of, read_recording, Options};
use smash_detect::sound;
use smash_detect::tools;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;

const HELP: &str = "\
smash-detect <recording> [options]      print observations as JSON lines
  --from S, --to S     only this part of the recording (seconds)
  --fps N              frames looked at per second (default 5)
  --names a,b,c        the nicknames to look for (default: all in data/names)
  --picture x,y,w,h    where the game's picture is in the recording's frame
                       (default: framed like the reference footage)
  --data DIR           the reference data (default: the crate's data/)
  --threads N          ffmpeg decoding threads (default 2)
  --time-offset S      add S to every time (for a file cut out of a longer
                       recording: where the cut starts)
  --sound FILE         the game's sound, when it is in a file of its own
  --sound-offset S     where that file starts on the recording's timeline
  --no-sound           picture only
  --no-picture         sound only
  --readings FILE      also write every frame's raw reading and every sound
                       hit to FILE (JSON lines)
smash-detect replay <readings file>     observations from saved readings

smash-detect live [--rate 1] [--names a,b,c] [--data DIR] [--readings FILE]
                 watch a feed while it is live: reads decoded pictures and
                 sound from standard input (the stream src/live.rs describes)
                 and prints each observation as soon as it is certain.
                 --rate is how many pictures a second to expect.
smash-detect frames <recording> [--fps 1] [--from S] [--to S] [--picture x,y,w,h]
                 [--threads N] [--time-offset S] [--no-sound]
                 write a recording as that stream, as fast as it decodes:
                 `smash-detect frames night.mp4 | smash-detect live` measures
                 the live path on a file

Tools that build the reference data (see data/build.sh):
smash-detect cut <recording> --region NAME --at T1,T2,... --out FILE.png
                 [--steady 18] [--drop red|blue|yellow|green] [--picture x,y,w,h]
smash-detect cut-glyph <recording> --region x,y,w,h --at T --out FILE.png
                 one digit of a damage number, as a shape
smash-detect learn-sound <recording> --name countdown|game --at T1,T2,...
                 --before S --length S --whiten S --threshold X --out FILE.json
                 [--keep 0.55] [--source TEXT]
smash-detect sound-hits <recording> --template FILE.json [--threshold X]
";

fn picture_arg(args: &Args) -> Result<Picture, String> {
    let n = args.numbers("picture")?;
    match n.len() {
        0 => Ok(None),
        4 => Ok(Some((n[0] as u32, n[1] as u32, n[2] as u32, n[3] as u32))),
        _ => Err("--picture wants x,y,w,h".into()),
    }
}

fn print(observations: &[Observation]) {
    let stdout = std::io::stdout();
    let mut w = BufWriter::new(stdout.lock());
    for o in observations {
        let _ = writeln!(w, "{}", serde_json::to_string(o).unwrap());
    }
}

fn analyse(args: &Args) -> Result<(), String> {
    args.only(&[
        "from", "to", "fps", "names", "picture", "data", "threads", "time-offset", "no-sound", "no-picture", "readings", "sound",
        "sound-offset",
    ])?;
    let recording = PathBuf::from(&args.positional[0]);
    let span = Span {
        from: args.number("from")?.unwrap_or(0.0),
        to: args.number("to")?,
        threads: args.number("threads")?.unwrap_or(2),
        time_offset: args.number("time-offset")?.unwrap_or(0.0),
    };
    let fps: f64 = args.number("fps")?.unwrap_or(5.0);
    let mut data = Data::load(&args.get("data").map(PathBuf::from).unwrap_or_else(data::default_dir))?;
    if let Some(names) = args.get("names") {
        data.keep_names(&names.split(',').map(|s| s.trim().to_string()).collect::<Vec<_>>());
    }

    let started = Instant::now();
    let options = Options {
        span,
        fps,
        picture: picture_arg(args)?,
        use_sound: !args.flag("no-sound"),
        use_picture: !args.flag("no-picture"),
        sound: args.get("sound").map(PathBuf::from),
        sound_offset: args.number("sound-offset")?.unwrap_or(0.0),
    };
    let lines = read_recording(&recording, data, &options)?;
    if let Some(path) = args.get("readings") {
        let mut w = BufWriter::new(std::fs::File::create(path).map_err(|e| format!("{path}: {e}"))?);
        for line in &lines {
            writeln!(w, "{}", serde_json::to_string(line).unwrap()).map_err(|e| e.to_string())?;
        }
    }
    print(&observe_with(&lines, Settings::for_rate(fps)));
    eprintln!("done in {:.1} s", started.elapsed().as_secs_f32());
    Ok(())
}

/// Watch the stream on standard input. Observations go to standard output
/// one line each, flushed at once; a line of progress goes to standard error
/// every ten seconds of feed, which also tells whoever started this that it
/// is alive.
fn watch_live(args: &Args) -> Result<(), String> {
    args.only(&["rate", "names", "data", "readings"])?;
    let mut readings = match args.get("readings") {
        Some(path) => Some(BufWriter::new(std::fs::File::create(path).map_err(|e| e.to_string())?)),
        None => None,
    };
    let rate: f64 = args.number("rate")?.unwrap_or(1.0);
    let mut data = Data::load(&args.get("data").map(PathBuf::from).unwrap_or_else(data::default_dir))?;
    if let Some(names) = args.get("names") {
        data.keep_names(&names.split(',').map(|s| s.trim().to_string()).collect::<Vec<_>>());
    }
    eprintln!("ready");
    let stdin = std::io::stdin();
    let mut input = std::io::BufReader::with_capacity(1 << 20, stdin.lock());
    let counts = live::run(
        &mut input,
        data,
        rate,
        |o| {
            let mut out = std::io::stdout().lock();
            let _ = writeln!(out, "{}", serde_json::to_string(o).unwrap());
            let _ = out.flush();
        },
        |at, c| eprintln!("alive at={at:.1} pictures={} sound={:.0}s hits={} observations={}", c.pictures, c.sound_seconds, c.sound_hits, c.observations),
        |line| {
            if let Some(w) = readings.as_mut() {
                let _ = writeln!(w, "{}", serde_json::to_string(line).unwrap());
            }
        },
    )?;
    eprintln!("the stream ended: {} pictures, {:.0} s of sound, {} observations", counts.pictures, counts.sound_seconds, counts.observations);
    Ok(())
}

/// Write a recording as the live stream, pictures and sound in time order.
fn frames(args: &Args) -> Result<(), String> {
    args.only(&["fps", "from", "to", "picture", "threads", "time-offset", "no-sound"])?;
    let recording = PathBuf::from(args.positional.get(1).ok_or("frames needs a recording")?);
    let span = Span {
        from: args.number("from")?.unwrap_or(0.0),
        to: args.number("to")?,
        threads: args.number("threads")?.unwrap_or(2),
        time_offset: args.number("time-offset")?.unwrap_or(0.0),
    };
    let fps: f64 = args.number("fps")?.unwrap_or(1.0);
    let mut video = VideoFrames::open(&recording, &span, fps, picture_arg(args)?)?;
    let mut audio = if args.flag("no-sound") { None } else { Some(AudioSamples::open(&recording, &span)?) };
    let stdout = std::io::stdout();
    let mut out = BufWriter::with_capacity(1 << 20, stdout.lock());
    let start = span.from + span.time_offset;
    // Sound goes out a tenth of a second at a time, up to each picture's moment.
    const CHUNK: usize = sound::SAMPLE_RATE / 10 * 2;
    let mut sent = 0usize; // bytes of sound
    let sound_at = |sent: usize| start + sent as f64 / 2.0 / sound::SAMPLE_RATE as f64;
    let mut send_sound = |out: &mut BufWriter<std::io::StdoutLock>, until: f64, sent: &mut usize| -> Result<(), String> {
        while let Some(a) = audio.as_mut() {
            if sound_at(*sent) >= until {
                break;
            }
            let bytes = a.read(CHUNK);
            if bytes.is_empty() {
                audio = None;
                break;
            }
            live::write_sound(out, sound_at(*sent), &bytes).map_err(|e| e.to_string())?;
            *sent += bytes.len();
        }
        Ok(())
    };
    while let Some((at, rgb)) = video.next() {
        send_sound(&mut out, at, &mut sent)?;
        live::write_picture(&mut out, at, FRAME_W as u32, FRAME_H as u32, rgb).map_err(|e| e.to_string())?;
    }
    send_sound(&mut out, f64::MAX, &mut sent)?;
    out.flush().map_err(|e| e.to_string())
}

fn replay(args: &Args) -> Result<(), String> {
    let path = args.positional.get(1).ok_or("replay needs a readings file")?;
    let lines = load_readings(Path::new(path))?;
    print(&observe_with(&lines, Settings::for_rate(rate_of(&lines))));
    Ok(())
}

fn cut(args: &Args) -> Result<(), String> {
    args.only(&["region", "at", "out", "steady", "picture", "drop"])?;
    let recording = args.positional.get(1).ok_or("cut needs a recording")?;
    let rect = layout::named_rect(args.get("region").ok_or("cut needs --region")?)?;
    let times = args.numbers("at")?;
    if times.is_empty() {
        return Err("cut needs --at T1,T2,...".into());
    }
    let out = PathBuf::from(args.get("out").ok_or("cut needs --out")?);
    let steady = args.number("steady")?.unwrap_or(18.0);
    let drop = match args.get("drop") {
        None => None,
        Some("red") => Some(LineColour::Red),
        Some("blue") => Some(LineColour::Blue),
        Some("yellow") => Some(LineColour::Yellow),
        Some("green") => Some(LineColour::Green),
        Some(other) => return Err(format!("--drop: '{other}' is not red, blue, yellow or green")),
    };
    let (kept, all) = tools::cut(Path::new(recording), picture_arg(args)?, rect, &times, steady, drop, &out)?;
    eprintln!("{}: {}x{}, {kept} of {all} pixels steady over {} frames", out.display(), rect.w, rect.h, times.len());
    Ok(())
}

fn cut_glyph(args: &Args) -> Result<(), String> {
    args.only(&["region", "at", "out", "picture"])?;
    let recording = args.positional.get(1).ok_or("cut-glyph needs a recording")?;
    let rect = layout::named_rect(args.get("region").ok_or("cut-glyph needs --region")?)?;
    let at = args.number("at")?.ok_or("cut-glyph needs --at")?;
    let out = PathBuf::from(args.get("out").ok_or("cut-glyph needs --out")?);
    let (w, h) = tools::cut_glyph(Path::new(recording), picture_arg(args)?, rect, at, 3, &out)?;
    eprintln!("{}: {w}x{h}", out.display());
    Ok(())
}

/// Print the raw reading of single frames (for looking into a misread).
fn read_frames(args: &Args) -> Result<(), String> {
    args.only(&["at", "data", "picture"])?;
    let recording = PathBuf::from(args.positional.get(1).ok_or("read needs a recording")?);
    let dir = args.get("data").map(PathBuf::from).unwrap_or_else(data::default_dir);
    for at in args.numbers("at")? {
        let mut reader = Reader::new(Data::load(&dir)?);
        let span = Span { from: at, to: Some(at + 0.5), threads: 2, time_offset: 0.0 };
        let mut frames = VideoFrames::open(&recording, &span, 30.0, picture_arg(args)?)?;
        let (_, buf) = frames.next().ok_or_else(|| format!("no frame at {at}"))?;
        // The same frame several times over, so the stock icons' look is
        // learned (from this frame: the count then says how many places
        // look like the first), with names, portraits and numbers read
        // every time.
        reader.identity_every = 0.0;
        reader.percent_every = 0.0;
        let mut reading = None;
        for _ in 0..9 {
            reading = Some(reader.read(at, &Frame::new(FRAME_W, FRAME_H, buf)));
        }
        println!("{}", serde_json::to_string(&reading).unwrap());
    }
    Ok(())
}

fn learn_sound(args: &Args) -> Result<(), String> {
    args.only(&["name", "at", "before", "length", "whiten", "threshold", "keep", "source", "out"])?;
    let recording = args.positional.get(1).ok_or("learn-sound needs a recording")?;
    let anchors = args.numbers("at")?;
    if anchors.len() < 2 {
        return Err("learn-sound needs at least two examples in --at".into());
    }
    let opt = tools::LearnSound {
        name: args.get("name").ok_or("learn-sound needs --name")?,
        anchors: &anchors,
        before: args.number("before")?.ok_or("learn-sound needs --before")?,
        length: args.number("length")?.ok_or("learn-sound needs --length")?,
        whiten_seconds: args.number("whiten")?.unwrap_or(0.0),
        threshold: args.number("threshold")?.ok_or("learn-sound needs --threshold")?,
        keep: args.number("keep")?.unwrap_or(0.55),
        source: args.get("source").unwrap_or(""),
    };
    let out = PathBuf::from(args.get("out").ok_or("learn-sound needs --out")?);
    for (at, score) in tools::learn_sound(Path::new(recording), &opt, &out)? {
        println!("example placed at {at:9.2}  score {score:.3}");
    }
    Ok(())
}

fn sound_hits(args: &Args) -> Result<(), String> {
    args.only(&["template", "threshold", "from", "to"])?;
    let recording = args.positional.get(1).ok_or("sound-hits needs a recording")?;
    let path = args.get("template").ok_or("sound-hits needs --template")?;
    let text = std::fs::read_to_string(path).map_err(|e| format!("{path}: {e}"))?;
    let mut template: sound::SoundTemplate = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    if let Some(t) = args.number("threshold")? {
        template.threshold = t;
    }
    let span = Span { from: args.number("from")?.unwrap_or(0.0), to: args.number("to")?, threads: 2, time_offset: 0.0 };
    let rows = audio_fingerprint(Path::new(recording), &span)?;
    for hit in sound::find_hits(&rows, span.from, &template) {
        println!("{:9.2}  {:.3}", hit.at, hit.score);
    }
    Ok(())
}

fn main() {
    let args = match Args::parse(std::env::args().skip(1), &["no-sound", "no-picture", "help"]) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("{e}\n\n{HELP}");
            std::process::exit(2);
        }
    };
    if args.flag("help") || args.positional.is_empty() {
        print!("{HELP}");
        return;
    }
    let result = match args.positional[0].as_str() {
        "replay" => replay(&args),
        "live" => watch_live(&args),
        "frames" => frames(&args),
        "cut" => cut(&args),
        "cut-glyph" => cut_glyph(&args),
        "read" => read_frames(&args),
        "learn-sound" => learn_sound(&args),
        "sound-hits" => sound_hits(&args),
        _ => analyse(&args),
    };
    if let Err(e) = result {
        eprintln!("smash-detect: {e}");
        std::process::exit(1);
    }
}
