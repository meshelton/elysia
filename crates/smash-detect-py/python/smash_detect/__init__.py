"""Reads recordings of Super Smash Bros. Ultimate: per game, who played which character,
the mode and who won.

    import smash_detect
    games = smash_detect.read_games("night.mkv", [(146.2, 388.4), (433.3, 574.8)])
    for g in games:
        print(g["mode"], [(p["name"], p["character"]) for p in g["players"]], g["winner_port"])

Needs ffmpeg on the PATH. The work is done by the Rust crate smash-detect
(crates/smash-detect in github.com/meshelton/elysia); README.md in this package lists
every field. `python -m smash_detect --help` has small tools: read a recording, list the
nicknames and characters it knows, and cut a new nickname or costume picture.
"""
from ._native import (
    FfmpegNotFoundError,
    SmashDetectError,
    __version__,
    character_name,
    cut,
    detect,
    known_labels,
    read_games,
)

__all__ = [
    "FfmpegNotFoundError",
    "SmashDetectError",
    "__version__",
    "character_name",
    "cut",
    "detect",
    "known_labels",
    "read_games",
]
