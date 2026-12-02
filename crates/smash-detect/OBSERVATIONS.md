# What `smash-detect` reports

**The spec is `packages/modules/smash/src/observations.ts`.** That file says what every kind of observation means, field by field, and what the rules (`rules.ts` beside it) do with it. This crate writes exactly that, and nothing else; this page only says how the crate does it. The two vocabularies were written apart and reconciled once the rules met a real night's observations (DECISIONS.md D47).

One JSON object per line:

```json
{"kind": "ko", "at": 4394.8, "data": {"port": 1, "stocks": 2, "percent": 131}}
```

`at` is the moment of the thing itself on the feed's timeline, not the moment the detector became sure of it. The command-line tool prints a recording's observations in order of `at`. `smash-detect live` prints each one as soon as it is certain, so slightly out of order (a KO's `at` can be earlier than that of an observation already sent).

Field names are camelCase. A label that could not be read is left out (no `null`, no `"unknown"`). Characters are filed under the module's ids (`slug` in `names.ts`: `mr-game-watch`, `r-o-b`, `king-k-rool`), which is the name of the portrait that matched, `data/characters/<character>~<note>.png`. Names are the nickname a name-plate picture was filed under (`data/names/<nickname>.png`).

## What is sent, and when

| Kind | Sent | Notes |
| --- | --- | --- |
| `screen` | on entering `in-game`, `results`, `lobby` or `other` | `in-game` is dated at the HUD's first frame (about 3.5 s before "GO!") and carries `players`; `other` with `reason: "hud-lost"` when the HUD was gone for 30 s |
| `go`, `game-set` | once per game | `sources` (`sound`, `picture`), `soundAt`/`soundScore`, `pictureAt`/`pictureScore`; `at` is the sound's time when there is one. `game-set` also carries `meters`: each port's stock count as believed at the call |
| `hud` | twice per game | 8 s after the meters appeared, and as the game ends with the whole game's votes (`final: true`); `since` is when the meters appeared; each meter: `port`, `colour`, `name`/`nameConfidence`, `character`/`characterConfidence`, `stocks` |
| `ko` | as a stock goes | `port`, `stocks` (left), `percent` (the damage believed before the icon went, when known) |
| `percent` | when a damage number changes | offline only (not sent at one picture a second); the rules record nothing for it |
| `results` | once the placements are read | `players: [{port, place}]`, and as evidence `frames`, `framesRead`, `score` |

A confidence is the share of the once-a-second readings that voted for the label, times their mean match: near 1 is a clean read all game.

## How it decides

- **Starts and ends** rest on the announcer (a fingerprint of the countdown and of "GAME!") and on the splash; the two are merged when within 2.5 s (4 s live, where a sound is only certain once its whole reference has gone by).
- **KOs.** A stock count lower than believed has to hold for 1.6 s and five frames (two seconds and three frames at one picture a second). A player's last stock blinks grey at high damage, so at one picture a second it has to be gone in six pictures in a row while the game is on; one going as "GAME!" is called is taken at the call when it is gone in the frames after it. Two stocks lost at once are two observations with the same `at`. Who scored is not read.
- **Who is playing.** Each meter's name plate and portrait are voted on once a second; the first `hud` is sent after 8 s, the final one at the end, and a label that did not win the vote is left out.
- **Results.** The placement digits must read the same in two frames (one very clear frame is enough at one picture a second).

`Settings::for_rate` in `src/machine.rs` has every number that changes with the picture rate.

## Not reported yet

The stage, who scored each KO (`ko-credit`), the detailed results (KOs, falls, damage), a meter's damage in a `hud`, timed battles, four or more players.
