"""Smoke test for an installed wheel: import it and read tests/fixture.mp4.

    python tests/smoke.py [path/to/fixture.mp4]

Run it with the wheel installed and from outside crates/smash-detect-py/python, so the
installed package is the one imported. Needs ffmpeg on the PATH.
"""
import sys
import tempfile
from pathlib import Path

import smash_detect

fixture = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent / "fixture.mp4"
print(f"smash_detect {smash_detect.__version__} from {Path(smash_detect.__file__).parent}")

progress = []
games = smash_detect.read_games(str(fixture), [(0.0, 12.0), (26.0, 38.0), (60.0, 70.0)],
                                on_progress=lambda done, total: progress.append((done, total)))
summary = [(g["found"], g["mode"], [(p["name"], p["character"], p["place"]) for p in g["players"]], g["winner_port"])
           for g in games]
expected = [
    (True, "1v1", [("pprct.", "Mr. Game & Watch", 1), ("szunami", "Little Mac", 2)], 1),
    (True, "ffa", [("shelly", "Incineroar", 2), ("szunami", "King K. Rool", 1), ("pprct.", "Donkey Kong", 3)], 2),
    (False, None, [], None),
]
assert summary == expected, summary
assert progress and progress[-1][0] == progress[-1][1], progress

observations = smash_detect.detect(str(fixture), 0.0, 25.0)
assert any(o["kind"] == "results" for o in observations), observations

labels = smash_detect.known_labels()
assert "szunami" in labels["names"] and "little-mac" in labels["characters"], labels
assert smash_detect.character_name("r-o-b") == "R.O.B."
assert smash_detect.character_name("rob") == "R.O.B."

# An extra reference folder: a name plate cut from the fixture under a new nickname is
# then read as that nickname (it is the same picture as the built-in "pprct.", so the
# two tie; only check that the cut works and the folder loads).
with tempfile.TemporaryDirectory() as extra:
    out = Path(extra) / "names" / "someone.png"
    kept, total = smash_detect.cut(str(fixture), "name:2:0", [2.0, 4.0, 6.0], str(out))
    assert out.is_file() and kept == total, (kept, total)
    assert "someone" in smash_detect.known_labels(extra)["names"]

try:
    smash_detect.read_games("no-such-file.mkv", [(0, 1)])
except smash_detect.SmashDetectError as e:
    assert "no such file" in str(e), e
else:
    raise AssertionError("a missing file should raise")

print("smoke test passed:", summary)
