#!/bin/sh
# Rebuilds everything in this directory from the night of 2026-11-30.
#
#   data/build.sh <path to game-preview.mp4> [path to the smash-detect binary]
#
# The times below were found by looking at the footage (see
# docs/spikes/smash-detector.md). "GO" and "GAME" are the moments of the two
# calls in the games used; game numbers count from 1 as in the old site's
# session list.
set -eu
REC=$1
BIN=${2:-$(dirname "$0")/../target/release/smash-detect}
OUT=$(dirname "$0")
mkdir -p "$OUT/sounds" "$OUT/splash" "$OUT/screens" "$OUT/places" "$OUT/names" "$OUT/characters"

# --- Sound -----------------------------------------------------------------
# Ten of the thirty games (every third: 1, 4, 7, ... 28). The first time of
# each list was set by eye to the frame where the splash appears; the others
# are the old site's markers plus a fixed offset and are lined up by the tool
# (it searches 1.5 s either way).
"$BIN" learn-sound "$REC" --name countdown \
  --at 149.75,841.07,1637.15,2322.19,3005.21,3726.87,4325.03,4915.49,5463.87,6142.55 \
  --before 3.6 --length 4.6 --whiten 1.0 --threshold 0.33 \
  --source "night 2026-11-30, games 1,4,7,...,28 (10 examples)" \
  --out "$OUT/sounds/countdown.json"
"$BIN" learn-sound "$REC" --name game \
  --at 389.65,1089.6,1746.7,2484.7,3198.7,3834.3,4463.2,5042.4,5646.1,6374.4 \
  --before 0.5 --length 5.0 --whiten 0 --threshold 0.68 \
  --source "night 2026-11-30, games 1,4,7,...,28 (10 examples)" \
  --out "$OUT/sounds/game.json"

# --- Splashes and screens ----------------------------------------------------
# "GAME!" 0.9 s after the call and "GO!" 0.45 s after it, in games 1, 4 and 7.
"$BIN" cut "$REC" --region game-splash --at 390.56,1090.54,1747.72 --out "$OUT/splash/game.png"
"$BIN" cut "$REC" --region go-splash --at 150.21,841.53,1637.61 --out "$OUT/splash/go.png"
# The arena lobby after games 4, 11 and 18.
"$BIN" cut "$REC" --region lobby-bar --at 1106,1108,1110,2760,2762,4304,4306,4308 --out "$OUT/screens/lobby-bar.png"

# --- Placement digits ----------------------------------------------------------
# "1" and "2" from the results of six two-player games won by the left player
# (games 5, 6, 8, 10, 18, 21), 0.4 s after the panels settle; "3" from the
# right panel of games 27 and 28. Several games, so that what lies behind the
# digit (the loser's series emblem, the stage) drops out of the template.
"$BIN" cut "$REC" --region place-digit:2:0 --at 1358.0,1607.0,2020.0,2493.2,4297.8,4872.8 --out "$OUT/places/1.png"
"$BIN" cut "$REC" --region place-digit:2:1 --at 1358.0,1607.0,2020.0,2493.2,4297.8,4872.8 --out "$OUT/places/2.png"
"$BIN" cut "$REC" --region place-digit:3:2 --at 6111.6,6112.0,6387.6,6388.0 --out "$OUT/places/3.png"

# --- Damage number digits --------------------------------------------------------
# Shapes cut from game 19, right-hand meter: the ones digit at moments when it
# showed each value, and "4" from the tens place of "148". Found by cutting
# the ones digit every 2.9 s through the game and looking at the result.
digit() { # digit <value> <x of the box> <time>
  "$BIN" cut-glyph "$REC" --region "$2,592,44,60" --at "$3" --out "$OUT/digits/$1.png"
}
mkdir -p "$OUT/digits"
digit 0 872 4332.8
digit 1 872 4344.4
digit 2 872 4382.1
digit 3 872 4376.3
digit 4 838 4399.5
digit 5 872 4443.0
digit 6 872 4431.4
digit 7 872 4347.3
digit 8 872 4399.5
digit 9 872 4367.6

# --- Names -------------------------------------------------------------------
# Ten moments spread over one game each. Game 3: shelly on the left, pprct. on
# the right. Game 4: szunami on the left.
spread() { # spread <go> <game>: ten times between the two calls
  awk -v a="$1" -v b="$2" 'BEGIN { for (k = 1; k <= 10; k++) printf "%s%.1f", (k > 1 ? "," : ""), a + (b - a) * k / 11 }'
}
"$BIN" cut "$REC" --region name:2:0 --at "$(spread 616.42 793.40)" --out "$OUT/names/shelly.png"
"$BIN" cut "$REC" --region name:2:1 --at "$(spread 616.42 793.40)" --out "$OUT/names/pprct..png"
"$BIN" cut "$REC" --region name:2:0 --at "$(spread 841.08 1089.64)" --out "$OUT/names/szunami.png"

# --- Characters ----------------------------------------------------------------
# One portrait per character and costume, from the first game it appears in:
# portrait <character~note> <players> <slot> <go> <game>
# The diamond behind a portrait has its player's colour (red, blue, green by
# slot on this night); those pixels are dropped so that a portrait cut in one
# slot matches as well in another.
portrait() {
  case "$3" in 0) colour=red ;; 1) colour=blue ;; *) colour=green ;; esac
  "$BIN" cut "$REC" --region "portrait:$2:$3" --at "$(spread "$4" "$5")" --drop "$colour" --out "$OUT/characters/$1.png"
}
portrait greninja~default        3 0  149.76  389.66
# A Mii's outfit takes its team's colour, so each player's Mii needs a
# portrait per colour it has been seen in (games 1, 2 and 4).
portrait mii-brawler~pprct-blue    3 1  149.76  389.66
portrait mii-brawler~szunami-green 3 2  149.76  389.66
portrait mii-brawler~pprct-red     3 0  436.90  576.08
portrait mii-brawler~szunami-blue  3 1  436.90  576.08
portrait mii-brawler~szunami-red   2 0  841.08 1089.64
portrait roy~default             3 2  436.90  576.08
portrait zelda~white             2 1 1395.76 1598.50
portrait donkey-kong~default     2 0 2322.20 2484.76
portrait dark-pit~default        2 0 2521.16 2743.88
portrait chrom~default           2 1 2785.10 2971.84
portrait diddy-kong~pink         2 0 3005.20 3198.78
portrait samus~teal              2 1 3233.68 3455.28
portrait kazuya~default          2 1 3895.40 4074.26
portrait mewtwo~default          2 0 4128.74 4289.62
portrait sheik~default           2 1 4128.74 4289.62
portrait mr-game-watch~default     2 0 4325.04 4463.18
portrait little-mac~wireframe-green 2 1 4325.04 4463.18
portrait zero-suit-samus~default 2 0 4501.12 4695.02
portrait sephiroth~default       2 0 4734.90 4864.36
portrait r-o-b~default           2 0 4915.50 5042.48
portrait incineroar~default      2 1 4915.50 5042.48
portrait isabelle~default        2 1 5078.20 5234.08
portrait ice-climbers~default    2 0 5271.44 5433.80
portrait bayonetta~default       2 1 5271.44 5433.80
portrait jigglypuff~default      2 0 5463.88 5646.20
portrait pit~yellow              2 1 5463.88 5646.20
portrait toon-link~default       2 0 5680.72 5874.30
portrait wario~default           2 1 5680.72 5874.30
portrait king-k-rool~white       3 1 5931.36 6103.12
