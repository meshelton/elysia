# Spike: the Smash detector, first version

2026-12-01. Status: **works on the one night it was built from; not yet tried on anything else.** Since 2026-12-02 it is connected to the site (D47): the section "Connected" at the end has the live pass at one picture a second and the night through the room.

`crates/smash-detect` reads a recording of the shared Smash screen (picture and game sound) and prints what happened as JSON lines. On the night of 2026-11-30 it found all 30 games, their players, characters, KOs and results, with the numbers below. Every one of those numbers comes from that single night, the same night the reference pictures and sounds were cut from, so they say the method works and say little about a different night, a different capture setup, or a feed that has been through the live room. What is needed to settle that is at the end.

Not done: the stage, who scored each KO, the detailed results screen (KOs, falls, damage given and taken), four or more players.

## The footage, and what was known about it

One recording: 114 minutes, 1280x720 at 30 frames a second, H.264 at 3.1 Mbit/s, stereo AAC. It stays outside the repository.

The old site's `session.json` for the night lists 30 games. Three things about it matter for reading the numbers:

- **Its game times are its own sound detector's output** (one start was edited by hand). They are a hint, not the truth. Measured against the picture, its start marker is 3.58 s before "GO!" (about half a second before the "3" of the countdown appears, just after the HUD comes up) and its end marker is about 1.27 s before the "GAME!" call (28 of 30 between 1.20 and 1.30 s, the other two 1.14 and 1.48), which is roughly the finishing blow.
- **Its mode is wrong for two games.** Games 1 and 30 are listed as "1v1" and are three-player games (the HUD and the versus screen both show three). Games nobody labelled seem to default to "1v1".
- **Players, characters and winners were entered by people** for 12 games (8 with a winner). Those are ground truth.

To have ground truth for the other 18 games, every game's versus screen (it prints the character names), HUD name plates and results screen were read by eye and written down in `crates/smash-detect/eval/2026-11-30.eyes.json`. Where the old site has labels, the two agree.

## What the screen looks like

Found by pulling frames across the night.

**Framing.** The game's picture sits inside a thin black border: x 24 to 1251, y 14 to 702 of the 1280x720 frame. Every position below is in that frame. A capture framed differently has to be mapped onto it (`--picture`).

**The order of screens** in an online arena: lobby (a ring seen from above, with a top bar showing the rule, "3 Stock · 7:00") → "READY to FIGHT!" → black, then the game's logo → versus screen for about 5 s (each player's panel prints the character's name and the nickname) → the stage with the HUD, and the countdown "3, 2, 1" at about one a second (the HUD is up 3.5 s before "GO!") → "GO!" splash for 0.8 s → play → often a zoomed finishing blow, during which the HUD is hidden for about a second → "GAME!" splash for about 2 s with the HUD still up → a white flash with the winner's series emblem → victory animation → a banner ("RED TEAM", "BLUE TEAM") → results panels → lobby.

**The night was played as a team battle with teams of one.** That is why the banner says "RED TEAM" and why the third meter is green, not yellow. Meters are red, blue, green, left to right.

**The HUD.** Each damage meter has, from the left: the character's portrait on a diamond in the player's colour; the damage number in big outlined digits; a small score badge above it; a thin line in the player's colour with the nickname on a dark see-through plate under it; and stock icons (tiny heads of the character) under the portrait's right corner.

| | Two players | Three players |
| --- | --- | --- |
| Right end of each meter's coloured line (x) | 479, 951 | 316, 714, 1113 |

Everything else is at the same place relative to that right end `e`, in both layouts:

| Element | Where |
| --- | --- |
| Coloured line | y 652 to 654, about 108 wide, ending at `e` |
| Name plate | x `e`−114 to `e`, y 656 to 670; text is white, centred |
| Portrait | 96x96 at x `e`−206, y 588 |
| Stock icons | about 15 px across, 16.6 px apart, the first at x `e`−150, y 677 to 690 |
| Damage number | digits about 45 px tall, the ones digit ending about 40 px left of `e`, y 596 to 648; a small decimal and "%" follow |

Four or more players use a different, smaller layout. There was no such game, so it is not measured and such a game is not seen at all.

**Things the HUD does** that a reader has to know:

- A meter shakes for a moment when its player is hit, portrait, number, icons and all, by a few pixels (the reader follows it up to 5 either way; the size of the shake was not measured). The number also flashes and swells.
- The number's colour runs from white through orange to dark red with damage.
- At high damage the game blinks a player's *first* stock icon grey, a little more than once a second (seen as two frames grey, two frames normal at five frames a second).
- A KO'd-out player's meter keeps its portrait, line and name and loses its number and icons.
- A Mii fighter's outfit takes its team's colour, so the same Mii has a different portrait on the red side than on the blue.
- Once, in game 15, the whole screen went to about a quarter brightness for 18 s mid-game (cause unknown). The HUD is there but too dark for the line test.

**The results screen.** One panel per player, left to right in port order, each with a big placement digit at its top right: a gold "1" with laurels, a silver "2", a bronze "3". The digit sits at the same place relative to its panel in both layouts. Each panel also lists KOs, falls, self-destructs and damage given and taken. A player who presses a button covers their panel with "READY FOR THE NEXT BATTLE", but the digit stays. The panels are up for one to three seconds. **In 2 of the 30 games nobody called the panels up at all**: the victory banner stayed until its timer ran out, and no placement digits were ever shown.

**Reference crops** are in the repository, all small:

- `crates/smash-detect/data/splash/game.png`, `go.png`: the two splashes (stage pixels transparent).
- `data/screens/lobby-bar.png`: the lobby's top bar.
- `data/places/1.png`, `2.png`, `3.png`: the placement digits.
- `data/names/*.png`: the three nicknames' name plates.
- `data/characters/*.png`: 30 portraits of 26 characters.
- `data/digits/0.png` to `9.png`: the damage number's digit shapes.
- `crates/smash-detect/tests/fixtures/`: the HUD strip of a two-player and a three-player frame, and the top of a two-panel and a three-panel results screen.

## How each thing is read

One comparison does most of the work: a small picture cut from the footage (a template), with the pixels that are not part of the thing made transparent, is laid over the same place in the frame, and the two are correlated over the template's opaque pixels. 1 is identical up to brightness and contrast; unrelated pictures give about 0. Templates are cut by taking the same region at several moments and keeping the per-pixel middle value; pixels that changed between the moments (the stage behind a portrait) become transparent.

| Reading | How |
| --- | --- |
| HUD on screen, player count | Each layout's line positions are tested: at least 70% of a line's columns must have the line's colour (a hue test) on two of its three rows, and *not* have it a few rows lower, where the dark name plate is. Two- and three-meter layouts put their lines in different places. |
| "GO!", "GAME!" by picture | The splash template against the splash's place, at an eighth of the size. |
| "GO!", "GAME!" by sound | A fingerprint (loudness in 40 pitch bands every 20 ms) is slid along the recording's and correlated; the references are averages of ten games' countdowns and calls, with the moments that differed between games (the music) masked out. The same idea as the old site's detector, written again in Rust, with its own references. |
| Nickname | The name plate, turned into "how white is each pixel", against each known nickname's plate. |
| Character | The portrait at half size against every portrait template. The diamond behind the portrait is cut out of the templates, so one cut on the red side matches on the blue. |
| Stocks | The look of a meter's stock icon is learned from the first three seconds of each game (the middle 10x10 pixels of the first icon's place; the stage moves behind it, the icon does not). After that the count is the rightmost place that still looks like it, searched up to 5 px either way for a shaking meter. |
| KO | The count stays lower for 1.6 s and five frames. The stock that ends a game cannot wait that long, so it is settled when "GAME!" is called: the one player on their last stock whose icon has been gone since the call. |
| Damage number | Digit shapes (body bright, outline dark, whatever the colour) are slid over the number's place. The ones digit is looked for at its fixed place, the tens and hundreds each just left of the last. The decimal is not read. |
| Placements | Each panel's digit box against the three digit templates; the layout whose weakest digit is strongest wins. |
| Lobby | The top bar's template. |

Then a state machine turns readings into observations, and nothing is believed from one frame: a HUD has to be there for a second to open a game; a splash has to be seen twice; names and characters are votes over the whole game (a reading votes when it matches at 0.65 or better and beats the next label by a margin; a label needs half the votes, else "unknown"); results have to be read the same way twice; a damage number has to be read twice running, and four times if it is lower than the last.

Sound and picture evidence of the same start or end are merged into one observation that says which of the two it rests on.

The output format is in `crates/smash-detect/OBSERVATIONS.md`.

## What was measured

`target/release/smash-eval <footage dir>` re-runs all of this. "Cut from" means the games a template or reference was built from; "other games" are the rest of the same night. That is the only kind of hold-out one night allows, and it is weaker than it sounds: thresholds were chosen after looking at the whole night, and two fixes (more Mii portraits; dropping the diamond from portraits) were made *because* other games failed. A second night is the real test.

| Reading | Games it was cut from | Other games | Notes |
| --- | --- | --- | --- |
| Games found | | 30 of 30, none extra | Against the old site's list. |
| Start by sound | 10/10, weakest match 0.63 | 20/20, weakest 0.45 | Threshold 0.33; the strongest wrong match all night was 0.25. |
| End by sound | 10/10, weakest 0.86 | 20/20, weakest 0.76 | Threshold 0.68; strongest wrong match 0.59. The narrowest margin of all the readings. |
| Start and end by picture | | 30/30 and 30/30 | Splash templates cut from 3 games. |
| Player count | | 30/30 by eye | The old list has 28/30: its two errors, not ours. |
| Nicknames | 4/4 ports | 62/62 ports | Templates from games 3 and 4. |
| Characters | 30/30 ports | 36/36 ports | 26 characters; 18 of them appear in one game only and have no "other game". |
| Characters and names, people's labels | | 28/28 and 28/28 | The 12 labelled games. |
| Placements | 8/8 | 20/20 | The 28 games that showed results. In the 2 that did not, none were reported. |
| Winner, people's labels | | 8/8 | From the placements. |
| Last player standing = winner | | 30/30 | From stock counts alone; the fallback when no results are shown. |
| KO list fits the outcome | | 30/30 | 153 KOs: three per loser, at most two for the winner, in every game. Tuned on this night until it fit. |

**Times.** "go" is 3.58 s after the old list's start marker (median; 29 of 30 within 0.02 s of that, and the one off by 0.4 s is the game whose marker was edited by hand). "game-set" is 1.28 s after its end marker (median; 28 of 30 between 1.20 and 1.30). Both offsets are this steady because the old markers come from the same two sounds, so this agreement shows the two sound detectors hear the same thing and is not an independent check of either. The picture is the independent check, below.

**Sound against picture.** They never disagreed about whether a game started or ended: all 60 moments were found by both. The picture's time for "GO!" is within −0.12 to +0.16 s of the sound's. For "GAME!" it is 0.10 to 0.38 s later, always later. Looked at frame by frame for two games: the "GAME!" splash fades in over about a quarter of a second, the sound's time (4463.18 in game 19) falls on its first faint frame (4463.1 to 4463.2) and the picture's (4463.4) on the first frame it matches well. So the sound is the better clock, by about a fifth of a second, and `at` uses it when it is there. For "GO!" (game 1) the splash first shows at 149.73, the sound says 149.76 and the picture 149.8.

**Checked by eye:**

- *Players and characters:* all 30 games (66 ports), from the versus screens and name plates. 66/66 and 66/66.
- *Placements:* all 28 results screens. 28/28.
- *KOs:* 16 picked at random out of 153. All 16 are real, on the right port, with the right count left. The time is the frame the icon goes; in 3 of the 16 it is one step (0.2 to 0.3 s) early.
- *Damage numbers:* 48 observations picked at random out of about 1970. 48/48 right. Separately, 50 single frames from 22 moments across the night were read directly: 48 right, one refused (the number was mid-shake), and one wrong (caught mid-flash, "128" read as "8"; the machine's "twice running" rule exists for that).
- *Damage numbers, by a rule:* damage only falls on a KO (to 0) or a heal. Of 1973 observations, 2 are lower than the one before without being 0; both were looked at and both are real (a Wario healing from 104 to 103; a number first seen again after the dark stretch). Before the "four reads to go down" rule there were 7, and the 5 extra were misreads where a dark-red hundreds digit went unseen (144 read as 44).
- *"Unknown" instead of a wrong guess:* could not be tested with a real stranger. Indirectly: in no game does the second-best nickname or character reach the voting threshold in more than 0.5% of readings (a label needs 50%). So had any one template been missing, that port would have read "unknown" and not somebody else.

## Where it fails, and why

- **A KO during a blackout is reported late.** In game 15 a stock was lost while the screen was dark; the KO is dated a few seconds after the HUD came back, which is up to about 20 s late. The total is right.
- **Costumes need their own portrait**, and a Mii needs one per team colour. Nothing else fails as often on new footage: 30 portraits for 26 characters after one night. A missing one reads as "unknown" (5 ports did, before the extra Mii portraits were cut).
- **Stock icons that look like the stage behind them.** The count compares colours in the icon's middle. A black icon over a black stage, or a pale one over a pale stage, can make an empty place look full; the KO is then missed until the stage changes. It did not happen in the end on this night, but Zelda's pale icons were the hardest case and drove three rounds of fixes.
- **The damage number's first digit at high damage.** Dark red on a dark outline has little contrast, and a missed leading digit gives a believable wrong number (44 for 144). The four-reads rule removed the cases seen; a true fall is then reported 1.6 s late.
- **Two players on their last stock when the game ends.** The splash's flashes hide icons; the rule for the final KO picks one player. A real double KO at the end would lose one.
- **Results that are never shown** (2 of 30) give no placements. The stock count gave the winner in both. The victory banner's colour would be a third source in team battles; it is not read.
- **"GAME!" by sound has the least room**: 0.76 for the weakest real one against 0.59 for the strongest false one, with a threshold chosen knowing both. The picture found all 30 as well, so one of the two can fail without losing the game. (At a low sound bitrate one did fail: see "Feed quality".)
- **Anything outside the assumptions is not seen at all**: four or more players, a capture without the black border or at another aspect ratio, a language other than English for the splashes, timed battles. A second player with a similar nickname has not been tried (three names, all quite different).

## Feed quality

The real system will not see this file. It will see the screen after a WebRTC room and a second recording. As a stand-in, three stretches of the night (five games: two two-player games with their results, two three-player games with theirs, and one more two-player game; 18 minutes in all) were encoded again the way a room would send them (H.264 baseline, no B-frames, low-latency settings, steady bitrate, Opus sound), and the detector's readings on each were compared with its readings on the same stretch of the original. `eval/feed-quality.sh` does all of it.

| | 720p, 7 Mbit/s, Opus 64k | 720p, 2.5 Mbit/s, Opus 64k | 720p, 1.2 Mbit/s, Opus 32k | 540p, 1.5 Mbit/s, Opus 32k |
| --- | --- | --- | --- | --- |
| HUD seen, of the frames the original saw it | 99.5 to 100% | 98.0 to 99.9% | 93.6 to 98.0% | 86.4 to 96.5% |
| Nickname: same / a different one | 100% / never | 99.8 to 100% / never | 99.3 to 100% / never | 99.8 to 100% / never |
| Nickname, mean match (0.93 to 0.96 on the original) | unchanged | −0.01 | −0.05 | −0.05 |
| Character: same / a different one | 99.8 to 100% / never | 99.7 to 100% / never | 99.7 to 100% / never | 99.6 to 100% / never |
| Stock count, same on a frame | 98.7 to 100% | 96.9 to 99.7% | 89.6 to 99.0% | 95.7 to 99.1% |
| Damage number, same on a frame | 99.7% (8 wrong of 5102) | 99.0% (30 wrong) | 96.7% (46 wrong) | 96.6% (45 wrong) |
| Placement digits, frames read the same | 59/59 | 59/59 | 59/59 | 59/59 |
| "GO!" and "GAME!" splashes, match | unchanged | unchanged | −0.02 at most | unchanged |
| Countdown by sound, match | −0.01 | −0.01 | −0.02 | −0.02 |
| "GAME!" by sound, match (0.86 to 0.92 on the original) | 0.80 to 0.87 | 0.80 to 0.87 | 0.70 to 0.75, **one of five not heard** | the same sound as the column before |
| Starts, ends, players, characters, results reported | all the same | all the same | all the same | all the same |
| KOs reported (26 on the original) | 26 the same | 25; 1 at the wrong time | 21; 5 lost or mistimed, 7 false or mistimed | 24; 2 at the wrong time |
| Damage numbers reported (381 on the original) | 381, none extra | 379, 2 extra | 371, 3 extra | 372, 5 extra |

What this says:

- **Who played what, and who won, did not change at any quality tried.** Names and portraits are matched over a whole game, and the placement digits are large.
- **KOs are the first thing to go.** They hang on a 10x10-pixel patch of a 15-pixel icon staying the same colour, and on the HUD being seen on most frames. At 2.5 Mbit/s one KO of 26 was dated 26 s early (a false alarm on a last stock); at 540p two were dated 10 and 15 s off; at 1.2 Mbit/s the three-player stretch (14 KOs) had five lost or mistimed and seven false or mistimed. The two games of the first stretch kept all 8 of their KOs at every quality.
- **"GAME!" by sound is sensitive to the sound's bitrate.** Opus at 64 kbit/s costs it 0.05 to 0.08; at 32 kbit/s it costs 0.16 to 0.21, which is most of the room it has, and one of five fell under the bar. The picture still found that ending, so no game was lost. The countdown, which is matched on sudden sounds only, hardly moved.
- **The HUD line test was too strict at first.** As first written it saw the HUD on only 67 to 76% of frames at 540p (a three-pixel line of a washed-out colour). Loosening the colour test brought that to 86 to 96% and cost nothing on the original (no false HUD outside games on the whole night, before or after). The numbers above are after.
- **The damage number degrades gently**: mostly it is not read on a frame, and the "twice running" rule keeps most of the wrong reads out.

What this does not say: a room also drops frames, lowers the resolution by itself when the uplink is poor, and loses packets; the recording is then a third encode; and LiveKit's actual settings for a game feed's picture and sound were not looked up. The bitrates above were picked to bracket what a 720p WebRTC stream usually gets. Only a real recording through the room settles it.

## Speed

The whole night (114 minutes) takes **192 s with `--threads 4`**, 36 times faster than real time, and **279 s with the default two threads**, on a 20-core desktop that other jobs were using (four-thread runs under heavier load took up to 270 s). Sound is 7 s of that. Nearly all the rest is ffmpeg decoding 720p H.264 and scaling: decoding alone, with nothing read, takes about 180 s (measured on five minutes and scaled up). The readers use one core.

Settings: 5 frames a second, frames at 1280x720; names and portraits read once a second, damage numbers every 0.4 s, everything else every frame; sound at 16 kHz mono.

If it had to be faster: this file has a keyframe every second, and decoding only keyframes would be several times quicker, but one frame a second is too few for the splashes and the results panels. Decoding at a lower size would not help much (the decode is the cost, not the scale).

## What a second night, or one recorded through the room, is needed to settle

1. **Do the sound references carry over?** They are ten examples from one night, one console, one capture chain. Another night, and above all one recorded through the room (Opus, possibly resampled, possibly with voices mixed in if the wrong track is used), will show whether 0.33 and 0.68 are still the right bars. "GAME!" is the one to watch.
2. **How many portraits are missing?** Count the "unknown" characters on a new night. That number is the running cost of this approach, and decides whether portraits should be cut by a person as they turn up (the tool exists) or read some other way, such as the character name the versus screen prints, which does not change with costume.
3. **Does the layout hold?** The same console through the room may arrive scaled or cropped differently. The line test will simply find no HUD if it does; `--picture` is the fix, and finding the picture's edges automatically is the next step if this happens more than once.
4. **A real feed's damage.** Dropped frames, resolution switches under load and packet loss are not in the re-encode test. Five frames a second is already sparse for the results panels (they were read on 6 to 16 frames per game); a feed that stalls for a second at the wrong moment loses them.
5. **A stranger.** Somebody whose nickname is not on file, to see "unknown" happen for real.
6. **Four players, and a true free-for-all** (not teams of one), for the HUD layout and the meter colours.

## Re-running

```sh
cd crates/smash-detect
cargo build --release
cargo test                                                        # no footage needed
target/release/smash-eval ~/.local/share/smash-clips-footage/2026-11-30-3s
eval/feed-quality.sh ~/.local/share/smash-clips-footage/2026-11-30-3s/game-preview.mp4
data/build.sh ~/.local/share/smash-clips-footage/2026-11-30-3s/game-preview.mp4   # rebuilds data/
```

`smash-eval` prints a one-line skip message when the footage is not there.

## Connected: one picture a second, and the night through the room (D47, 2026-12-02)

Every number here is still from the one night, the night the references were cut from.

**The vocabulary** is now the Smash module's (`packages/modules/smash/src/observations.ts`); `OBSERVATIONS.md` says how the crate produces it. `smash-eval` and the Rust tests read the new names.

**The live path.** `smash-detect live` reads decoded pictures and sound from standard input (the record stream in `src/live.rs`, which the relay-side decoder writes) and prints each observation as soon as it is sure of it. `smash-detect frames <file> --fps 1 | smash-detect live` runs the same code over a recording, which is how the whole night was measured below. Sound hits are found in a sliding half minute and believed once a second of sound has followed them, so a "GAME!" is heard about six seconds after the call; the live settings wait 7.5 s for it, so the heard time (finer than a picture a second) dates both ends of a game.

**What one picture a second does to each reading**, the whole night through the rules and `Detection.observe` on Postgres (`apps/server/test/smashRealNight.test.ts`), against the offline pass at five pictures a second:

| Reading | Five a second (offline) | One a second, with sound | One a second, no sound |
| --- | --- | --- | --- |
| Games found, extra | 30, 0 | 30, 0 | 30, 0 |
| Start within 1 s (worst) | 30 (0.39 s) | 30 (0.39 s) | 21 (3.75 s) |
| End within 2 s (worst) | 30 (0.21 s) | 30 (0.21 s) | 30 (0.85 s) |
| "GO!" from | sound and splash, 30 | sound and splash 21, sound 9 | splash 21; the other 9 from the HUD, about 3.5 s early |
| "GAME!" from | sound and splash, 30 | sound and splash, 30 | splash, 30 |
| Nicknames, characters | 66, 66 of 66 | 66, 66 | 66, 66 |
| Results screens read; winners right | 28 of 28; 30 | 28; 30 | 28; 30 |
| KOs | 153, every game's list fits | 150: 145 the same within 3 s, 8 missing, 5 extra; 27 of 30 lists fit | 149: 144, 9, 5; 27 |
| KO timing against offline (worst) | – | 1.8 s | 1.8 s |
| Damage numbers | 1973 | not sent | not sent |

What had to change in the detector for one picture a second, each tried on the night: frame-counting windows stretched (`Settings::for_rate`); a KO needs three pictures over two seconds; a last stock lost while the game is on needs six pictures in a row (a high-damage icon blinks grey about once a second; before this, 20 of 30 games' KO lists fitted); one lost as "GAME!" is called may be seen in one picture after the call (the HUD goes a second or two later); a single picture of a splash at 0.7 or more is enough (on this night that caught "GAME!" in all 30 games and "GO!" in 21, and no other picture of the night scored that high; without it, a feed without sound lost six games); damage numbers are not sent ("the same number twice running" means a number that stood a second); the stock icons are learned from twelve pictures. What one picture a second cannot do: the "GO!" splash is often between pictures, so without sound some starts are dated by the HUD, 3.5 s early; KO times are good to a second rather than a fifth.

**Cost of the live pass**, measured during the end-to-end night below (i9-10850K, load 2.7 to 6.8): the decoder (GStreamer, keyframes only, a 720p30 feed at 6 Mbit/s) 3.0% of one core and 93 MB; the detector 1.6% and 9 MB.

**The night through the room**, end to end (`apps/web/e2e/smash-live.mjs`): 20 minutes of the night (games 26 to 30) published over WHIP into the relay in real time, re-encoded as OBS would (H.264 6 Mbit/s, a keyframe a second, Opus), watched live through the relay's reader copy and the GStreamer decoder (keyframes only). Live: 5 of 5 games, starts within 0.03 s and ends within 0.08 s of the truth, 14 of 14 players and characters, 5 winners; KOs 29 of 35 (the detector was killed in one game and missed three there). After the night the offline pass over the relay's recorded files (picture and sound in two files, through signed links): everything right, 35 KOs. DECISIONS.md D47 has the table. So a feed that has been through the room (one more encode, WebRTC, the relay's recording) read as well as the original file did on this stretch; what a lossy network or a real OBS does is still untried.
