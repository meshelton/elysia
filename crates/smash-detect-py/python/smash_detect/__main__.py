"""Small tools around smash_detect.

    python -m smash_detect games RECORDING START-END [START-END ...]
        who played what in the games between those times (seconds)
    python -m smash_detect read RECORDING [--from S] [--to S]
        the detector's raw observations, one JSON object per line
    python -m smash_detect labels [--extra DIR]
        the nicknames and characters it knows
    python -m smash_detect cut RECORDING --at T1,T2,... --players N --player P
                               (--nickname NAME | --character ID[~NOTE]) --into DIR
        a new reference picture, cut from a recording, saved in DIR

Cutting a reference: find a game where the new nickname or costume is on screen and note
it's player P of N (counting the damage meters from the left) and ten or so moments in that
game (seconds; spread out, so the stage behind the portrait changes and is left out). Then

    python -m smash_detect cut night.mkv --players 2 --player 1 --at 300,310,320,330,340,350 \\
        --nickname Sam --into my-references

writes my-references/names/Sam.png. With --character mii-brawler~sam-red it writes
my-references/characters/mii-brawler~sam-red.png (the part after ~ is a free note, so one
character can have several costumes). Pass the folder as extra_data= to read_games, or
--extra here. A name plate shows the nickname as typed in the game; the file name is what
the detector reports.
"""
import argparse
import json
import sys
from pathlib import Path

import smash_detect

# The colour of each player's diamond behind the portrait, as on the night the detector was
# built from (2 players: red, blue; 3 players: red, blue, green). --colour overrides it.
COLOURS = {2: ["red", "blue"], 3: ["red", "blue", "green"]}


def times(text):
    return [float(t) for t in text.split(",") if t.strip()]


def main(argv=None):
    p = argparse.ArgumentParser(prog="python -m smash_detect", description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="tool", required=True)

    g = sub.add_parser("games", help="who played what in the games between the given times")
    g.add_argument("recording", type=Path)
    g.add_argument("games", nargs="+", metavar="START-END")
    g.add_argument("--extra", type=Path, help="a folder of extra reference pictures")

    r = sub.add_parser("read", help="raw observations as JSON lines")
    r.add_argument("recording", type=Path)
    r.add_argument("--from", dest="from_s", type=float, default=0.0)
    r.add_argument("--to", dest="to_s", type=float)
    r.add_argument("--extra", type=Path, help="a folder of extra reference pictures")

    lab = sub.add_parser("labels", help="the nicknames and characters it knows")
    lab.add_argument("--extra", type=Path, help="a folder of extra reference pictures")

    c = sub.add_parser("cut", help="cut a nickname or character picture from a recording")
    c.add_argument("recording", type=Path)
    c.add_argument("--at", type=times, required=True, help="moments in one game, in seconds: T1,T2,...")
    c.add_argument("--players", type=int, choices=(2, 3), required=True, help="how many damage meters")
    c.add_argument("--player", type=int, required=True, help="which meter, 1 = leftmost")
    what = c.add_mutually_exclusive_group(required=True)
    what.add_argument("--nickname", help="the nickname to file the name plate under")
    what.add_argument("--character", help="the character id, e.g. mii-brawler~sam-red")
    c.add_argument("--colour", choices=("red", "blue", "yellow", "green"),
                   help="that player's colour (default: as on the reference night)")
    c.add_argument("--into", type=Path, required=True, help="the folder of extra reference pictures")
    args = p.parse_args(argv)

    if args.tool == "labels":
        print(json.dumps(smash_detect.known_labels(args.extra), indent=2))
    elif args.tool == "read":
        for o in smash_detect.detect(args.recording, args.from_s, args.to_s, extra_data=args.extra):
            print(json.dumps(o))
    elif args.tool == "games":
        wanted = []
        for text in args.games:
            start, _, end = text.partition("-")
            wanted.append((float(start), float(end)))
        for g in smash_detect.read_games(args.recording, wanted, extra_data=args.extra,
                                         on_progress=lambda done, total: print(f"  {done / 60:.0f} min read",
                                                                               file=sys.stderr)):
            players = ", ".join(f"{p['name'] or '?'} ({p['character'] or '?'})" for p in g["players"])
            winner = next((p["name"] or f"player {p['port']}" for p in g["players"] if p["port"] == g["winner_port"]), "?")
            print(f"{g['start']}-{g['end']}: " + (f"{g['mode']}: {players}; winner {winner}" if g["found"] else "no game seen"))
    elif args.tool == "cut":
        if not 1 <= args.player <= args.players:
            sys.exit(f"--player: 1 to {args.players}")
        slot = args.player - 1
        if args.nickname:
            region, out, drop = f"name:{args.players}:{slot}", args.into / "names" / f"{args.nickname}.png", None
        else:
            region = f"portrait:{args.players}:{slot}"
            out = args.into / "characters" / f"{args.character}.png"
            drop = args.colour or COLOURS[args.players][slot]
        kept, total = smash_detect.cut(args.recording, region, args.at, out, drop=drop)
        print(f"{out}: {kept} of {total} pixels steady over {len(args.at)} moments")
        if kept < total * 0.3:
            print("  Few pixels stayed the same: check the times are all in one game, with that player there.")


if __name__ == "__main__":
    main()
