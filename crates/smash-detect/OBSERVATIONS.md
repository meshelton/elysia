# What `smash-detect` reports

One JSON object per line:

```json
{"kind": "ko", "at": 4394.8, "data": {"port": 1, "stocks_left": 2}}
```

- `kind`: what was seen (the list below).
- `at`: when it happened, in seconds on the recording's own timeline. This is the moment of the thing itself, not the moment the detector became sure of it: a KO is reported about 1.6 s after it happened, a start or end about 2.5 s after, each with the earlier time in `at`.
- `data`: depends on the kind.

The command-line tool prints a recording's observations in order of `at`. A live caller gets them from `Machine::push_frame` as they become certain, so slightly out of order (a KO's `at` can be earlier than that of an observation already sent).

Ports are numbered from 1, left to right as the damage meters stand on screen. In online play this is the order the game gave the players, P1 first.

Characters are named by the file name of the portrait that matched (`data/characters/<character>~<note>.png`), lower case with dashes: `mr-game-and-watch`, `king-k-rool`, `rob`. Names are the nickname the name-plate picture was filed under (`data/names/<nickname>.png`). Either can be `"unknown"`: nothing on file matched well enough, often enough.

This is the detector's own vocabulary. It was written before the Smash module's observation schemas existed; the two still have to be reconciled.

## `screen`

The kind of screen changed.

| Field | |
| --- | --- |
| `state` | `"game"`: the in-game HUD is up. `"results"`: the placement digits of the results screen are up. `"lobby"`: the online arena's lobby. `"other"`: anything else (menus, character select, loading, the victory animation). |
| `players` | With `"game"`: how many damage meters, 2 or 3. |
| `reason` | With `"other"`: `"hud-lost"` when a game ended without a "GAME!" (the HUD was gone for 30 s). |

`"game"` is dated at the first frame with a HUD, which is about 3.5 s before "GO!" (the HUD is up through the countdown).

## `go`

The game started: the announcer's "GO!" and the "GO!" splash.

| Field | |
| --- | --- |
| `sources` | `["sound", "picture"]`, or just one of them. |
| `sound_at`, `sound_score` | When the countdown was heard (the moment of "GO!", to 20 ms) and how well it matched, 0 to 1. `null` if not heard. |
| `picture_at`, `picture_score` | The first frame with the splash and its best match. `null` if not seen. |

`at` is the sound's time when there is one, else the picture's. The two are merged when they are within 2.5 s.

## `game-set`

The game ended: the announcer's "GAME!" and the "GAME!" splash. Same fields as `go`, and:

| Field | |
| --- | --- |
| `stocks` | Each port's stock count at the end, as last counted (`null` where it never could be). |
| `last_standing_port` | The one port with stocks left, or `null` if that is not exactly one port or a count is missing. A fallback: `results` is the better word on who won. |

## `hud`

Who is playing. Sent twice per game: once 8 s after the HUD appeared (`final: false`), and once when the game ends, with the whole game's votes (`final: true`, dated at the end).

| Field | |
| --- | --- |
| `players` | 2 or 3. |
| `mode` | `"1v1"` (two meters), `"ffa"` (more, all lines of different colours), `"teams"` (two meters share a colour). A guess from the HUD alone. |
| `final` | See above. |
| `since` | When the HUD first appeared. |
| `ports` | One entry per meter: `port`; `colour` of the meter's line (`"red"`, `"blue"`, `"yellow"`, `"green"`, or `null`); `name` and `name_confidence`; `character` and `character_confidence`; `stocks` (as last counted, or `null`). |

A confidence is the share of the once-a-second readings that voted for the label, times their mean match: near 1 is a clean read all game, 0 goes with `"unknown"`.

## `ko`

A player lost a stock.

| Field | |
| --- | --- |
| `port` | Who. |
| `stocks_left` | How many they have now. |

`at` is the first frame the stock icon was gone. The stock that ends a game is dated at the "GAME!" call. Two stocks lost in one go are two observations with the same `at`. A stock lost while the HUD could not be seen is dated when the HUD came back. Who scored the KO is not read.

## `percent`

A player's damage number changed.

| Field | |
| --- | --- |
| `port` | Who. |
| `percent` | The whole part of the number (the decimal is not read). |

Sent when the same number has been read twice in a row (0.4 s apart) and differs from the last one sent. `at` is the first of the two reads. Numbers the player passed through in under a second are skipped. A number lower than the last one sent, other than 0, needs four reads in a row (a heal is rare; a misread hundreds digit is not), so a real heal arrives about 1.6 s late. After a KO the number goes to 0.

## `results`

The results screen's placements.

| Field | |
| --- | --- |
| `players` | 2 or 3 panels. |
| `places` | Each port's placement, 1 = winner. |
| `winner_port` | The port placed first, or `null` if not exactly one. |
| `frames`, `frames_read` | How many frames read these placements, of how many frames read at all. |
| `score` | The weakest digit's match on the best frame, 0 to 1. |

`at` is the first frame the digits were read. The rest of the results screen (KOs, falls, self-destructs, damage given and taken) is not read.

## Not reported yet

The stage, who scored each KO, the detailed results, timed battles, four or more players.
