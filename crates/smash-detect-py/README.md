# smash-detect for Python

Python bindings for [`crates/smash-detect`](../smash-detect): give it a recording of Super Smash Bros. Ultimate and the times of its games, and it says, per game, who played which character, the mode, and who won. Made for the clip site at [pprct/smash-clips](https://github.com/pprct/smash-clips), whose uploader already finds the games by sound.

How well it reads, and where it fails, is in [docs/spikes/smash-detector.md](../../docs/spikes/smash-detector.md). In short: it was built from one night of footage (2026-11-30, 30 games) and every number measured comes from that night.

## Install

Wheels for Windows x64, macOS (Apple silicon and Intel) and Linux x64 are attached to the GitHub pre-releases tagged `smash-detect-py-v<version>` on this repository. One wheel per platform serves every CPython from 3.10 on (the stable ABI, "abi3"). Install by URL, e.g.

```sh
pip install "smash-detect @ https://github.com/meshelton/elysia/releases/download/smash-detect-py-v0.1.0/smash_detect-0.1.0-cp310-abi3-manylinux_2_28_x86_64.whl"
```

It needs **ffmpeg** on the PATH at run time (it decodes through ffmpeg pipes), and nothing else: no network, no model files. The reference pictures and sounds are inside the module.

## Use

```python
import smash_detect

games = smash_detect.read_games("night.mkv", [(146.2, 388.4), (433.3, 574.8)])
```

`read_games(recording, games, *, known_names=None, extra_data=None, picture=None, threads=2, use_sound=True, on_progress=None)`

- `games`: `(start, end)` pairs in seconds, either may be `None`. Only these stretches of the recording are read (from 20 s before each start to 75 s after each end, for the results screen). The 114-minute reference night took a little over three minutes with `threads=4` and five and a half with the default two; ffmpeg's decoding is nearly all of it.
- `known_names`: only look for these nicknames (default: all on file).
- `extra_data`: a folder of extra reference pictures (below).
- `picture`: `(x, y, w, h)`, where the game's picture is in the recording's frame, if the recording is not framed like the reference footage (the game's picture filling the frame, inside a thin black border).
- `on_progress(seconds_read, seconds_to_read)`: called every 30 s of recording read. Ctrl+C, or an exception raised in it, stops the reading.
- The GIL is released while reading.

It returns one dict per game, in the order given:

| Field | |
| --- | --- |
| `start`, `end` | As given. |
| `found` | Whether a game was seen on screen there. If not, everything below is empty. |
| `mode` | `"1v1"` (two damage meters), `"ffa"` (three, all different colours), `"teams"` (two meters share a colour), or `None`. |
| `players` | One dict per damage meter, left to right (below). Two or three; four or more players are not read. |
| `winner_port` | The port of the winner, or `None`. |
| `winner_from` | `"results"` (the results screen's placements) or `"stocks"` (no results screen was shown; the one player with stocks left when "GAME!" was called), or `None`. |
| `go_at`, `game_at` | When the detector saw the game start ("GO!", or the HUD) and end ("GAME!"), in seconds, or `None`. |

A player:

| Field | |
| --- | --- |
| `port` | 1, 2, 3 from the left. |
| `name` | The nickname whose name plate matched, or `None` when none matched well enough. |
| `name_confidence` | 0 to 1: the share of the game's once-a-second readings that voted for it, times how well they matched. |
| `character` | The fighter's name as the game prints it (`"Mr. Game & Watch"`, `"R.O.B."`), or `None`. |
| `character_id` | The detector's id for it (`"mr-game-watch"`): the file name of the portrait that matched, up to the `~`. Ids follow the Smash module's slugs since 0.2.0; the 0.1.0 ids (`mr-game-and-watch`, `rob`, `rosalina-and-luma`, `banjo-and-kazooie`) are still understood, so reference pictures cut with them keep working. |
| `character_confidence` | As for the name. |
| `colour` | The colour of the line under the meter (`"red"`, `"blue"`, `"yellow"`, `"green"`), or `None`. |
| `place` | The placement on the results screen (1 = won), or `None`. |

This shape is this package's own: it stays the same when the detector's internal observation names change.

Other functions:

- `detect(recording, from_s=0.0, to_s=None, **same options)`: the detector's raw observations, dicts `{"kind", "at", "data"}`, including KOs and damage. Their names are the detector's own ([OBSERVATIONS.md](../smash-detect/OBSERVATIONS.md)) and may change between versions.
- `known_labels(extra_data=None)`: `{"names": [...], "characters": [...]}` on file.
- `character_name(id)`: `"r-o-b"` (or the older `"rob"`) to `"R.O.B."`.
- `cut(recording, region, at, out, *, drop=None, picture=None)`: cut a reference picture (below).

Errors are raised as `smash_detect.SmashDetectError`; a missing ffmpeg as its subclass `smash_detect.FfmpegNotFoundError`, with a message that says how to install it.

## A new nickname or costume

Names are recognised by a picture of the name plate, and characters by a picture of the HUD portrait, one per costume. Built in are the three nicknames and 26 characters of the reference night (`python -m smash_detect labels`). Someone new reads as `None` until their picture is added; no new release is needed for that:

```sh
python -m smash_detect cut night.mkv --players 2 --player 1 --at 300,310,320,330,340,350,360,370 --nickname Sam --into my-references
python -m smash_detect cut night.mkv --players 2 --player 1 --at 300,310,320,330,340,350,360,370 --character mii-brawler~sam-red --into my-references
```

`--players` is how many damage meters are on screen, `--player` which one (1 = leftmost), and `--at` moments in one game (seconds) when that player is on screen; spread them out, so the stage behind the portrait changes and is left out. Then pass `extra_data="my-references"` to `read_games`. The folder has the layout of the detector's own [`data/`](../smash-detect/data): `names/<nickname>.png`, `characters/<character-id>~<note>.png`.

## Build and release

```sh
python -m venv .venv && .venv/bin/pip install maturin==1.16.0
.venv/bin/maturin build --release    # a wheel for this machine, in target/wheels
cargo test --release                  # the Rust tests (reads tests/fixture.mp4; needs ffmpeg)
.venv/bin/pip install target/wheels/*.whl && .venv/bin/python tests/smoke.py
```

`tests/fixture.mp4` is a 50-second stand-in recording made by `tests/make-fixture.sh` from crops already in `crates/smash-detect/tests/fixtures`: no footage.

`.github/workflows/smash-detect-py.yml` builds the wheels for every platform and smoke-tests each. Pushing a tag `smash-detect-py-v<version>` (matching `version` in Cargo.toml) also publishes them as a GitHub pre-release.

## Licence

The repository has no licence file yet, so neither does this package.
