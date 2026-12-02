# smash-detect

Reads a recording of a Super Smash Bros. Ultimate screen (picture and game sound) and prints what happened: games starting and ending, who played which character, stocks lost, damage numbers, and the results screen's placements.

A first version, built from one night of footage. What it gets right and wrong, and how that was measured, is in [docs/spikes/smash-detector.md](../../docs/spikes/smash-detector.md). The output format is in [OBSERVATIONS.md](OBSERVATIONS.md).

## Run it

```sh
cargo build --release
target/release/smash-detect recording.mp4 > observations.jsonl
target/release/smash-detect recording.mp4 --from 4100 --to 4500   # part of it
target/release/smash-detect --help
```

It needs `ffmpeg` on the path to decode (video at 5 frames a second scaled to 1280x720, sound at 16 kHz mono, both through pipes) and nothing else at run time: no network, no model. A 114-minute 720p recording takes a little over three minutes with `--threads 4` and under five with the default two; nearly all of that is ffmpeg decoding.

The recording has to be framed like the footage this was measured on (the game inside a thin black border); for anything else pass `--picture x,y,w,h` with where the game's picture is. See `src/layout.rs`.

## How it is put together

| | |
| --- | --- |
| `src/image.rs`, `layout.rs` | Frames, shrunken patches, one comparison (masked correlation), and where things are on screen. |
| `src/hud.rs`, `percent.rs` | One frame in, a reading out: the damage meters' lines, names, portraits, stock icons, damage numbers. |
| `src/reader.rs` | All of a frame's readings, plus splashes, results digits and the lobby. |
| `src/sound.rs` | Sound in, countdown and "GAME!" hits out. |
| `src/machine.rs` | Readings and hits in, observations out. Nothing is believed from one frame. |
| `src/decode.rs`, `pipeline.rs` | ffmpeg pipes and the whole path for a file. |
| `src/data.rs`, `tools.rs`, `data/` | The reference pictures and sounds, and the tools that cut them from footage. |
| `src/eval.rs`, `compare.rs`, `eval/` | Measuring. |

The readers take plain RGB frames and PCM samples; only `decode.rs` and `pipeline.rs` know about ffmpeg.

## Reference data

Everything the detector compares against is in `data/`, cut from footage by `data/build.sh` (which lists every time and region used). Adding a character, a costume or a nickname is one command and one new PNG:

```sh
# a portrait: the left meter of a two-player game, at ten moments of that game
target/release/smash-detect cut recording.mp4 --region portrait:2:0 --drop red \
  --at 4340,4350,4360,4370,4380,4390,4400,4410,4420,4430 --out data/characters/mr-game-and-watch~default.png
# a nickname: the same meter's name plate
target/release/smash-detect cut recording.mp4 --region name:2:0 \
  --at 4340,4350,4360,4370,4380,4390,4400,4410,4420,4430 --out data/names/pprct..png
```

A file's label is its name up to the first `~`. Pixels that changed between the moments given (the stage behind a portrait) are made transparent and do not count; `--drop red` does the same for the red diamond the left player's portrait sits on.

## Measure it

```sh
cargo test                                   # unit tests and small real crops; no footage needed
target/release/smash-eval <footage dir>      # the whole night against session.json and the by-eye readings
eval/feed-quality.sh <game-preview.mp4>      # the same stretches re-encoded worse, compared reading by reading
```

`smash-eval` prints a skip message when the footage directory is not there. The footage is not in the repository.
