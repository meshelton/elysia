# Smash Clips 2.0 — Design Doc

Nov 30, 2026 · @Michael Shelton

## Summary and goals

Smash Clips becomes the place where the whole session happens: everyone logs in, joins the live room in the browser, and the server records, splits, scores and clips the night with no OBS recording and no upload step. Under the hood it is event sourced on Effect: every fact is an event in Postgres, Effect Cluster actors own each session, match, player and clip, and one `alchemy deploy` stands the whole thing up.

**Goals**

1. **One live room on our own domain.** Webcams, mics and any number of game feeds (capture card, PC window, one point-of-view feed per player) in a self-hosted LiveKit room, so no one depends on peer-to-peer upload bandwidth.
2. **Server-side recording.** Every person's camera and mic and the game feed are recorded as separate tracks on one server clock. No local recording, no upload, no sync offsets.
3. **Automatic game splitting.** Game modules split each session into matches. Smash is the first module: computer vision finds each game's start, end and mode (1v1, free-for-all, 2v2). Factorio is next, from the game's own data; other games plug in the same way.
4. **Stats.** Players, characters, stage, winner, KO timeline and results-screen numbers for every game, rolled up into records and an OpenSkill rating.
5. **Clips.** The current manual clipper stays. New: suggested KO highlights, a live "Clip that!" button, and a face-follow mode that puts each person's face over their character.
6. **Real accounts.** BetterAuth with Discord sign-in replaces the shared password.
7. **Event sourced and replayable.** Better detector or new stat? Replay the log and every old night is re-scored.
8. **One deploy, any provider.** Alchemy provisions the servers, cluster, database and bucket from one TypeScript program.

**What changes vs. today**

| Today | 2.0 |
| --- | --- |
| OBS records game + 3 audio tracks locally | Game feed published to the room; server records it |
| Friends' cams come in via vdo.ninja, Source Record saves them | Everyone publishes to LiveKit; egress records each track |
| `upload.py` makes previews on the host's PC and uploads | Server workers assemble the session and make previews |
| Manual per-cam sync offsets | One server clock; offsets only for fine-tuning |
| One shared password | Per-person accounts (BetterAuth + Discord) |
| No database (bucket JSON) | Event log in Postgres, everything else a projection; media stays in the bucket |
| Markers from OBS chapters | Markers from the detector and the live "Clip that!" button |

The session viewer, the ffmpeg clipper, share links and the admin page carry over (rebuilt in React). The pull-from-GitHub-every-2-minutes deploy is replaced by `alchemy deploy`.

## Architecture

The system runs on two servers joined by a private network. The **app server** holds the React app, the API, the app runner pool and Postgres. The **media server** holds LiveKit (server, Egress, Ingress), the vision runner pool and rendering. Both runner pools form one Effect Cluster. Computer vision is a Rust library loaded with Neon, and every Neon export is async: the work runs on Rust threads and hands Node a promise, so the event loop only pays for handing over a frame. A hard crash in native code can still kill its process, which is why vision lives on the media server, away from the API and the database. Alchemy deploys all of it. The highlighted boxes are the code we write.

```mermaid
flowchart TB
  B["Browsers (React app)"]
  F["Game feeds: capture card, PC window, POVs (OBS via WHIP)"]
  subgraph APP["App server (DO Droplet, NYC3)"]
    CA["Caddy (HTTPS)"] --> AR["App runners (Effect): API, BetterAuth, React app; Session/Match/Player/Clip entities; projections"]
    AR <--> PG["Postgres: event log, projections, cluster storage"]
    MI["Module infra (e.g. Factorio server)"]
  end
  subgraph MEDIA["Media server (DO CPU-Optimized Droplet, NYC3)"]
    CM["Caddy (HTTPS)"] --> LK["LiveKit server, Ingress (WHIP), Redis; media on 7882/UDP"]
    LK -->|live frames| VR["Vision runners (Rust via Neon): detector, render workflows"]
    LK --> EG["LiveKit Egress: records every track"]
  end
  B -->|site, API| CA
  B <-->|signalling, media| LK
  F -->|WHIP| CM
  AR <--> LK
  VR <-->|cluster over VPC| PG
  PG -->|WAL-G| BB["Backup bucket (R2 or B2)"]
  VR <--> BK["Bucket (DO Spaces, NYC3): raw tracks, originals, previews, clips"]
  EG --> BK
```

Browsers load the React app and call the API on the app server, and send media straight to LiveKit on the media server. Each server has its own hostname and its own Caddy container for HTTPS (`clips.example.com` for the app, `live.example.com` for LiveKit signalling, WHIP and TURN over TLS), so no SNI routing is needed. Egress writes recordings to the bucket. Entities on the app runners own sessions, matches, players and clips; the vision runners host the live detector and the heavy workflows (offline detection, face tracking, clip rendering), reading live frames from LiveKit on the same machine. Viewers stream video from the bucket through presigned links, as today.

**Stack**

| Layer | Choice |
| --- | --- |
| Frontend | React, LiveKit React components for the room |
| API and backend | Effect (v4): HttpApi, Schema, @effect/sql-pg |
| Auth | BetterAuth (Discord, invites, roles) |
| Actors, workflows, singletons, crons | Effect Cluster, storage in Postgres, two runner pools |
| Event store and projections | Postgres `events` table + projection tables, all Schema-typed |
| Computer vision | Rust library via Neon, async exports only: imageproc, ort (YuNet), ocrs |
| Live frames | @livekit/rtc-node on the vision runners, same machine as LiveKit |
| Video processing | ffmpeg, spawned from Effect |
| Ratings | openskill (npm), as a projection |
| HTTPS | A Caddy container on each server |
| Backups | WAL-G (or pgBackRest) to a second provider's bucket |
| Infrastructure and deploy | Alchemy (Infrastructure as Effects) |
| Media storage | DO Spaces in NYC3 (S3 API); backups to Cloudflare R2 or Backblaze B2 |

## Event model and actors

Every fact is an event appended to one log, each stream is owned by exactly one Effect Cluster entity, and everything people look at is a projection that can be rebuilt by replaying the log.

**Actors (Effect Cluster entities).** One instance per id, handling one message at a time, so each actor's state needs no locks. Each entity is the only writer to its stream.

| Entity | Id | Commands it accepts | Events it writes |
| --- | --- | --- | --- |
| Session | one per night | Start, Join, PublishFeed, RecordTrack, AddMarker, End | `SessionStarted`, `ParticipantJoined`, `FeedPublished`, `TrackRecorded`, `MarkerAdded`, `SessionEnded`, `SessionAssembled` |
| Match | random UUID, ordered by start time | Observe (from the game module), Correct | Core: `MatchStarted`, `PlayerIdentified`, `MatchEnded`, `MatchCorrected`. Plus the module's own events (Smash: `KO`, `ResultsRead`) |
| Player | player id | LinkOnlineName, Merge | `OnlineNameLinked`, `PlayerMerged` |
| Clip | clip id | Request, Complete, Fail | `ClipRequested`, `ClipRendered`, `ClipFailed` |

**Other cluster pieces**

- **Workflows** (persisted steps that resume on another runner after a crash): session assembly, offline detection pass, clip rendering (including face-follow).
- **Singletons** (one running copy across the cluster): the live detector for the current session, on the vision runners.
- **Crons**: delete raw egress files after assembly, apply the bucket lifecycle rule, nightly projection consistency check.

**How vision feeds the actors.** The vision code never writes events. It sends `Observe` messages ("GO! at 132.4 s", "port 2 lost a stock") to the Match entity, which checks them against its state and decides what becomes an event. Raw frames never travel as cluster messages: they stay inside the vision runner.

**Ids, detector runs and duplicates**

- Every id is a random UUID (sessions, matches, clips, players). Matches are ordered by their start time, never numbered, so a match found later never renumbers the others.
- Every detector pass has a run id (`live`, then one per offline run). Observations carry it, and the Match entity records which run each event came from. A new offline run explicitly supersedes the previous run for that session: the entities emit `DetectionRunSuperseded`, and projections drop the old run's events and keep the new run's. Matches the new run also finds keep their ids (matched by start time within a tolerance), so corrections stay attached.
- Every Observe message and every LiveKit webhook carries an idempotency key (run id + feed + timestamp + kind, or the webhook's event id). Entities ignore keys they've already seen, so retries and re-sends never double-count. Webhook signatures are verified before anything is recorded.

**Projections** (rebuilt from the log at any time): session list and timelines, games and per-game stats, head-to-head and character records, OpenSkill ratings, KO highlight suggestions, the live scoreboard (pushed to browsers).

**Why it pays off**

- Improve the detector, then re-run the offline pass on old nights: new `Observe` messages produce corrected events, and every stat rebuilds.
- Change the rating formula or add a stat: replay into a fresh projection table, then swap it in.
- "Fix this match" is a `MatchCorrected` event that points at the match's id, so corrections have an audit trail and survive both projection replays and detector re-runs.

## Game modules

The core knows nothing about any particular game; everything game-specific lives in a module, and Smash is the first one. A session with no module still works: room, feeds, recording, markers, a manual "new match" button, "Clip that!" and manual clips.

**What stays in the core**

Live room, feeds, recording, sessions, markers, the manual clipper, accounts, the event store, the cluster, deploys, and a deliberately tiny shared vocabulary:

- `MatchStarted { mode? }`
- `PlayerIdentified { player, feed?, team? }`
- `MatchEnded { outcome? }`, where `outcome` (placements or teams) is optional, since a farming co-op has no winner
- `MatchCorrected`, plus the core's own `MarkerAdded`

Everything else (`KO`, `Kill`, `RoundWon`, `CropHarvested`) is defined by the module that needs it, under its own namespace (`smash/KO`).

Not every game has matches. A module can define its own entities for longer-lived things, such as Factorio's World, which spans many sessions; a night of play is then one period linked to that world.

**What a module defines**

| Part | What it is |
| --- | --- |
| Identity | Id, name, match modes (if it has matches) |
| Feed layout | One shared screen, or one POV feed per player |
| Observation sources | Rust vision detector (Neon), or the game's own data: a mod's log file, remote commands (RCON), replay files, an API |
| Player identity | How in-game players map to people: name tags read off screen, the feed's owner, or in-game usernames |
| Entities | Optional entities of its own beyond Match, e.g. a long-lived World |
| Event schemas | Its namespaced events, as Effect Schemas |
| Rules | Which observations become events, applied by its entities |
| Infrastructure | Optional Alchemy resources it adds to the stack, e.g. a game server container, its volume and port |
| Capabilities | Declares a ranked outcome (turns on ratings for that game and mode), highlight rules, clip layouts |
| Projections and UI | Its stats tables and React stats components |

**Rust side.** The Neon library exposes one detector interface (frames from a feed in, observations out) and a registry keyed by module id. A module with no vision ships no Rust.

**Examples**

| Module | Feeds | Source | Highlights | Ratings |
| --- | --- | --- | --- | --- |
| Smash Ultimate (first) | One shared screen | Vision: HUD, splashes, results screen | KOs | Yes, per mode |
| Factorio (second) | POV per player | Server-side mod log + RCON, no vision | Deaths, rockets, milestones | No |
| A PC shooter (example) | POV per player | Demo files or vision | Multi-kills, kill cam | Yes |

## Accounts and login

BetterAuth handles sign-in inside the Effect API on the app runners, with Discord as the sign-in method; everything else trusts the session it creates.

**Effect everywhere, Rust as a library.** BetterAuth is a TypeScript library: its handler is mounted in the Effect HTTP server, and the React app uses its client. All backend code is Effect; the only other language is the Rust vision library, loaded into Node with Neon (see Architecture).

**Sign-in**

- Discord OAuth as the main way in, since the whole group is already there. Email magic links as a fallback.
- Invite-only: new accounts need an invite link from an admin, so random Discord users can't sign up.
- Roles: **admin** (sessions, deletes, renames), **member** (everything else), **guest** (joins one live room through a one-time link, no archive access).
- Public clip links stay as an opt-in per clip, like `PUBLIC_CLIP_LINKS` today, so Discord embeds still work.

**Users vs. players.** A *user* is a login; a *player* is someone who appears in games. Each user owns one player. A player has one or more **online names** (the Switch profile nickname shown in-game), so a renamed Switch keeps its history. A guest who shows up in games gets a player with no user, and can be claimed later.

**How identity reaches the rest of the system**

- The API issues each person's LiveKit access token with identity = user id and name = display name. Every recorded track is then labelled with who it belongs to.
- Entities and workflows run inside the cluster and are reached only through the API or each other, so they need no auth of their own.

## Live room

The site gets a `/live` page where everyone joins one LiveKit room with camera and mic, and any number of game feeds are added alongside: a capture card, a PC window, or one point-of-view feed per player.

**Room page**

- Built with LiveKit's JS client and React components: a big game view, a strip of webcams, per-person volume, mute, and a device picker.
- Joining = signed in (or a guest link) + a token from the web app. One standing room per night; the session is created when the first track is published.
- Voice happens in the room, so Discord isn't needed for audio. Each mic is its own recorded track, which replaces the 3-track OBS audio setup.

**Feeds**

A feed is a video track (with optional audio) owned by one person and tagged with a kind: `camera`, `mic` or `game`. A session can have any number of game feeds, and each is recorded separately.

| Feed source | How | Best for |
| --- | --- | --- |
| Capture card | Picked as a camera on the room page | Consoles |
| PC window or screen | Browser screen share; the picker can be limited to windows | Quick, no install. Audio is limited: tab audio works, a whole screen gives system audio, per-window audio is newer in Chrome |
| OBS via the companion app | WHIP to LiveKit Ingress, set up automatically (below) | PC games: best quality, and only that game's audio |

**Point-of-view feeds.** When each player sees their own screen, each publishes their own game feed. The feed's owner is the player, so identity needs no detection, the viewer can switch between POVs, and clips can pick which POVs to show.

**Capture companion (automatic OBS).** A website can't start programs, so a small desktop companion app (Tauri, so Rust) does it. The room page's "Go live with OBS" button opens it through a custom link carrying a one-time feed token.

1. Find OBS (30 or newer, for WHIP), or offer to install it.
2. Write a dedicated OBS profile and scene collection: game or window capture, plus that application's audio only.
3. Launch OBS with `--profile`, `--collection`, `--minimize-to-tray` and `--startstreaming`. OBS has no true headless mode; minimized to the tray is the closest.
4. Point OBS's WHIP output at LiveKit Ingress with the feed's token, and use OBS's built-in WebSocket API to pick the window, watch health, and stop at the end of the night.

On Linux, use the Flatpak OBS build: the Ubuntu 24.04 PPA build lacks WHIP. Later, the companion could capture and publish directly with LiveKit's Rust SDK and skip OBS entirely.

**Who receives what.** By default, people in the room receive only the player feeds: webcams and mics. Game feeds are opt-in per viewer (one POV, or a grid), with LiveKit sending low-resolution layers for thumbnails and full quality only for the feed being watched. Recording and detection always take every feed at full quality, on the server itself, so they cost no internet bandwidth. Ask for H.264 at roughly 6–12 Mbps per game feed, so HUD text stays readable and tracks record straight to MP4.

**Audio caution.** System audio includes everyone else's voices from the room, which would echo back to them. PC game audio should come from OBS's per-application capture, or be left off.

**Live features**

- **Scoreboard.** The live detector posts game events into the room: "Game 7: 2v2", "Mark KO'd Sam", final placements, session standings.
- **Clip that!** A button (and a hotkey) on the room page saves a marker at the current time. The marker lands in that night's session, and the clip suggestion appears in the viewer with everyone's webcams already lined up.
- **Recording indicator** and a "stop for the night" button for admins.

## Recording and session pipeline

LiveKit auto egress records every track to the bucket as it is published. When the night ends, a workflow assembles the files into a session and makes the previews, so the site shows the session a few minutes later with nothing uploaded by hand.

**Recording**

- Auto egress is set on room creation, so each published track is recorded without an API call.
- Track egress copies video as-is: H.264 lands as MP4, VP8/VP9 as WebM. Audio is decoded and re-encoded to stereo Opus in OGG, which is fine for our mixes.
- Files go straight to the bucket under `raw/<room>/<participant>/<track>-<start>.<ext>`. Raise egress's per-file duration limit above the longest night (e.g. 6 h).
- Webhooks (`egress_started`, `egress_ended`, `track_published`) become TrackRecorded events on the night's Session stream: who, which track, kind (`camera`, `mic`, `game`), and the exact start and end time on the server clock.

**Drops and rejoins.** A reconnect publishes a new track, so one person can have several files in a night. The assembler lays them on one timeline by their start times and fills the gaps with black or silence, so every person's track runs the full length of the session.

**Assembly (a durable workflow, started when the room closes or an admin ends the night)**

1. Collect the night's egress files and their start times.
2. Pick the reference feed (the module decides; with no module, the first game feed); its start is the session's time zero. Everyone else's offset = their start minus the reference feed's start, already accurate to well under a second.
3. Join each person's pieces (lossless where possible) into one original per person, and write `original/` files.
4. Make previews with the same settings as today's uploader: game at 720p with a keyframe every second and all audio mixed; webcams at 360p, silent.
5. Run the module's offline pass, if it has one, over the recorded feeds (it refines the live results; see Game detection).
6. Emit SessionAssembled. The projections update and the session appears on the site.

The existing `session.json` shape is kept as an export, so the current viewer code keeps working while it is moved onto the database.

## Smash module: detection and stats

The vision library (Rust, loaded into Node with Neon) watches the game feed a few frames per second, follows the screen through Ultimate's fixed menus and HUD, and reports what it sees to the Match entity. Template matching and OCR do the work; no model training is needed to start.

**Screen states** (the detector's state machine, one loop per game)

1. Menus / lobby
2. Character select
3. Stage select
4. Loading
5. In game: from "GO!" to "GAME!"
6. Results: placements, then the detailed results screen
7. Back to 1 or 2

A game = steps 5–6. Start and end come from the "GO!" and "GAME!" splashes and from the HUD appearing and disappearing.

**Per game, in order of difficulty**

| Field | How | Confidence |
| --- | --- | --- |
| Start / end time | "GO!" and "GAME!" templates, HUD present | High |
| Mode | Number of damage meters (2, 3 or 4); matching meter colours in pairs = 2v2 | High |
| Players | Online name in each damage meter, OCR fuzzy-matched to known online names | High |
| Characters | Portrait in each damage meter vs. a template set | High |
| Stage | First in-game frames vs. stage templates | Medium–high |
| KOs (who died, when) | Stock icon count drops; the meter "explodes" | High |
| KO credit (who got it) | The KO-er's meter briefly shows flames | Medium in FFA/2v2 |
| Damage over time | OCR on the HUD percent | Medium (noisy) |
| Placements, damage given/taken, falls, self-destructs | One frame of the detailed results screen | High |

**Names.** Online play always shows each player's Switch nickname, so mapping a port to a person is automatic. Because there are only a handful of known names, the OCR only has to pick the closest one. An unknown name creates a "who is this?" prompt.

**Live and offline passes.** The same Rust code runs twice. Live: a cluster Singleton on the vision runners joins the room as a hidden participant with `@livekit/rtc-node`, on the same machine as LiveKit, and hands about 4 frames a second to the detector. Only its findings go to the Match entity as `Observe` messages; the entity writes the events and the scoreboard projection pushes them to the room. Offline: a workflow step re-runs the detector on the full recording at a higher frame rate, and its result is what's kept. The results screen always wins when the two disagree.

**Stats and ratings**

- Kept separately by mode: 1v1 records, FFA placements, 2v2 team records.
- Head-to-head, by character, by stage, best duos, KO and self-destruct leaderboards, average game length.
- One rating across all modes with **OpenSkill** (an open-source TrueSkill-style system that handles 1v1, FFA and teams), updated after each game.
- A "fix this match" button on every match for misreads; edits are `MatchCorrected` events, and the stats projections rebuild.

**Assumptions.** Stock battles, online play, one capture setup. Timed matches and items-heavy modes are later additions.

## Factorio module (second)

Factorio gets its data straight from the game: a small server-side mod logs events, the module reads them, and every player's view is a POV feed. There's no vision code, no matches and no ratings, which makes it a good test of the module interface.

**Server.** The module adds a Factorio headless server to the Alchemy stack as a Docker container (`factoriotools/factorio`) with a volume for saves, 34197/UDP for players and RCON kept private on the server. The group has run a Factorio server before; this one runs on the app server.

**Data path**

1. A server-side mod (built on the MIT-licensed Events Logger mod, or a small one of our own) listens to game events and appends one JSON line per event with `helpers.write_file` to `script-output`, written for the server only.
2. The module tails that file from the shared volume. The game can't read the wall clock, so each line carries the game tick and the module stamps server time as it reads it. Server and recordings share one clock, so events line up with the video.
3. Observations go to the module's entities, which decide what becomes an event. RCON fills in on-demand numbers: production stats, the evolution factor, who's online.

**Entities and events**

| Entity | Id | Events (namespaced `factorio/`) |
| --- | --- | --- |
| World | one per save | `WorldCreated`, `ResearchFinished`, `RocketLaunched`, `MilestoneReached`, `EvolutionSampled` |
| Play period (the core Match, no outcome) | session + world | Core `MatchStarted` / `MatchEnded`; `PlayerDied { cause }`, `ChatMessage`, `EntitiesBuilt { by, count }`, `ProductionSampled` |

Players map to people by their Factorio username, linked once like an online name.

**What it shows**

- Highlights: every player death (cause included, so train deaths get their own leaderboard), the first rocket, research milestones, big biter attacks. A clip shows the dying player's POV with their webcam.
- World timeline across all sessions: milestones in real time and game time, science per minute over weeks, evolution over time.
- Per player: playtime, things built, deaths by cause.
- Live room ticker: "Rocket launched", "Mark was hit by a train".

## Clip modes

There are four clip modes: the manual layout from today's clipper, suggested highlights, face-follow (Smash), and multi-feed layouts for POV games.

**1. Manual (today's clipper, unchanged).** In/Out, pick tracks, drag webcams where you want them, re-encode with ffmpeg.

**2. Suggested highlights.** Every KO and every "Clip that!" marker becomes a one-click suggestion: KO time minus \~8 s to plus \~3 s, both players' webcams included. A session page lists them per game, so a night's best moments are a few clicks away.

**3. Face-follow.** Each player's webcam face is cut out as a circle and pinned over their character, following them around the stage.

How face-follow works:

1. **Find the character.** In Ultimate, each player's name floats in a tag above their character, and online that tag shows the Switch nickname. The detector already knows each name, so it learns what each tag looks like in the first seconds of the game. Then it follows each tag frame by frame, searching near its last position. The tag's colour (port or team colour) helps tell tags apart.
2. **Place the bubble.** The bubble sits just below the tag, with a per-character offset (Bowser's head is lower under his tag than Pichu's). Positions are smoothed so the bubble glides instead of jittering.
3. **Find the face.** On each player's webcam, the YuNet face model (MIT-licensed, under 1 MB, run with ort) finds the face every frame. The crop is smoothed and padded, so small head movements don't shake the bubble.
4. **Handle the edge cases.** Tags sometimes disappear for a moment: hold the last position, then fade out after \~0.5 s. Off-screen or KO'd: hide the bubble until the respawn. No face found: fall back to the centre of the webcam.
5. **Render.** ffmpeg does the drawing. The clip workflow writes each bubble's per-frame face crop and position as ffmpeg commands (sendcmd driving crop and overlay), adds a circular mask and a ring in the player's colour, and encodes H.264/AAC like today's clips. Rust only computes positions; ffmpeg moves the pixels.

Clip options: face-follow per person on/off, bubble size slider, ring on/off. It works for all three Smash modes; in 4-player games it shows four bubbles.

Cost: per-frame tracking and compositing for a 30 s 1080p60 clip is a few thousand frames of work. Expect a minute or two on the larger server (to be measured in the prototype).

**4. Multi-feed layouts.** For games with POV feeds: pick which feeds to include, side by side or picture-in-picture, with each player's webcam on their own view. A module that defines an elimination-style event can offer a "kill cam" layout: the killer's and victim's views side by side around that moment.

## Data model

Postgres holds three things: the append-only event log, the projection tables built from it, and Effect Cluster's own storage. Media files stay in the bucket, as today.

**Event log** (one table, append-only, every payload checked by an Effect Schema)

| Column | Meaning |
| --- | --- |
| `global_seq` | Position in the whole log; projections remember the last one they applied |
| `stream_id` | e.g. `session/0193f1a0-…`, `match/0193f1c2-7c41-7b3e-9a5d-…`, `player/0193e2b4-…`, `clip/0193f3d9-…` |
| `version` | Position within the stream; unique per stream, so two writers can't both append |
| `type` | Event name, e.g. `KO` |
| `payload` | JSON, decoded by the event's Schema |
| `meta` | Who or what caused it (user id, vision run id, workflow id), schema version |
| `at` | Server time it was recorded |

**Projections** (rebuildable at any time from `global_seq` 0)

| Projection | Feeds |
| --- | --- |
| `sessions`, `tracks`, `markers` | Session list, viewer timeline |
| `matches, match_player``s` | Match list and highlights; module stats live in module tables (e.g. smash\_kos) |
| `records` | Head-to-head, best duos, leaderboards (modules add their own, e.g. Smash by character and stage) |
| `ratings` | OpenSkill rating per player, with history |
| `clips` | Clip list, share links |
| `players`, `player_aliases` | Linking in-game names (Switch nicknames, Factorio usernames) to people |
| `scoreboard` | Live room overlay (pushed to browsers) |

BetterAuth keeps its own tables (users, sessions, accounts, invites); those are not event sourced.

**Cluster storage.** Effect Cluster keeps shard ownership and messages that must survive a restart in its own Postgres tables, so mailboxes and workflow steps survive a crash. Our own code needs no separate queue or broker (LiveKit still needs Redis).

**Backups and secrets.** The event log is the source of truth, so Postgres is backed up continuously with WAL-G (or pgBackRest): base backups plus WAL streamed to a bucket at a second provider, with point-in-time restore. Media gets a nightly copy of originals and clips to that same second bucket. Secrets (BetterAuth, Discord, LiveKit keys, bucket keys) live in Alchemy's encrypted secrets, and Alchemy's state is kept remotely, not on one laptop. Phase 1 includes one full restore drill.

**Bucket layout**

```
raw/<room>/<participant>/<track>-<start>.<ext>   egress output, deleted after assembly
sessions/<id>/original/<track>.<ext>             one full-length original per track
sessions/<id>/preview/<track>.mp4                light browser previews
sessions/<id>/frames/<game>-results.png          the results-screen frame each game was read from
clips/<clip>/<nice-name>.mp4                      finished clips
```

Keeping the results-screen frame for each Smash game makes every stat checkable, and makes the "fix this match" screen easy to build.

## Hosting and capacity

Two DigitalOcean Droplets in NYC3 on one VPC, both created by `alchemy deploy`: an app server (about 4 vCPUs, 8 GB) and a media server (a CPU-Optimized Droplet, about 8 vCPUs, 16 GB). NYC3 is close to the group, and the stack creates a new Spaces bucket there. Outgoing bandwidth (\~100–170 GB a session) mostly leaves the media server and comes out of the account's pooled Droplet transfer allowance, with overage at $0.01 per GiB; traffic between the two Droplets over the VPC is free.

**What `alchemy deploy` creates**

| Piece | Where | How it's deployed |
| --- | --- | --- |
| Droplets, VPC, cloud firewalls, SSH keys, DNS records | Both | Small custom Alchemy resources built on `@distilled.cloud/digitalocean` (the Effect-native DigitalOcean SDK from the Alchemy team). The only provider-specific part |
| Docker on each server | Both | A `Docker.Context` per server over SSH; the two form a Docker swarm (app server as manager) |
| Caddy (HTTPS) | Both | `Docker.Container`, one per server and hostname |
| Postgres (events, projections, cluster storage) + WAL-G | App | Alchemy's Docker cluster database, on a volume |
| App runner pool (API, BetterAuth, entities, React app) | App | `SwarmPool`, placed on the app server |
| Vision runner pool (detector, workflows, rendering, Neon module) | Media | `SwarmPool`, placed on the media server |
| LiveKit server, Egress, Ingress, Redis | Media | `Docker.Container` resources with UDP port mappings |
| Module infrastructure (e.g. Factorio server) | App | Contributed by the module's Alchemy layer |
| Media bucket | — | A new DO Spaces bucket in NYC3, created by the stack through the SDK's Spaces/S3 layer, with its own per-bucket keys. The old site and its bucket aren't touched; 2.0 starts with no sessions |
| Backup bucket | — | A second provider: Cloudflare R2 (Alchemy's Cloudflare provider) or Backblaze B2 |

LiveKit recommends at least 4 CPUs and 4 GB per egress instance, and the vision runners need room for detection and rendering, hence the 8 vCPU media server. Ingress passes WHIP media through without transcoding by default; keep it that way, so the OBS feeds cost almost no CPU. Offline passes and clip renders queue behind the live session on game nights.

**Bandwidth per 3-hour session (estimate)**

- Webcams to everyone (the default): 5 people × 4 viewers × \~2.5 Mbps ≈ 50 Mbps.
- Game feeds: only to viewers who opt in. A Smash night with 2 viewers watching full quality ≈ 20 Mbps; a 5-POV game with everyone watching one POV ≈ 40–50 Mbps.
- Recording upload to the bucket: everything recorded, about 25 Mbps on a Smash night (one \~10 Mbps game feed, five cams, mics), plus \~8 Mbps per extra POV feed.
- Total ≈ 75–125 Mbps for 3 hours ≈ 100–170 GB per session, about 0.5–0.7 TB a month, inside DigitalOcean's pooled Droplet allowance. Each POV player also needs \~6–12 Mbps of upload at home.

**Storage** grows about as today: \~30 GB per session (game \~13 GB, five cams \~17 GB), \~130 GB a month. The bucket lifecycle rule (a cluster cron) (delete originals after N days, keep previews and clips) still applies.

**Firewall and ports.** App server: 80/443 TCP, plus 34197/UDP when the Factorio module is on. Media server: 80/443 TCP (signalling, WHIP, TURN over TLS) and 443/UDP (TURN), 7881/TCP (ICE over TCP fallback) and 7882/UDP. LiveKit runs in single-port mode (`rtc.udp_port: 7882`), multiplexing all media on one UDP port, so a normal container port mapping works. Everything else (Postgres, Redis, RCON, cluster traffic) stays on the private network.

**Moving hosts.** The DigitalOcean resources are the only provider-specific part of the stack. Swap them for another provider's VMs and the app code, cluster code and container definitions stay the same. Compare CPU-Optimized Droplet sizes for the media server before committing. The current $6 droplet can be retired once 2.0 is live.

**Provider options** (judged on what LiveKit needs: inbound UDP)

| Provider | Verdict | Why |
| --- | --- | --- |
| DigitalOcean (NYC3) | Pick | Droplets and Spaces in one place near the group; pooled transfer with $0.01/GiB overage; free VPC traffic. No native Alchemy provider, but the distilled SDK makes custom resources small |
| Hetzner (Ashburn) | Fallback | Cheapest CPU and a native Alchemy provider, but US servers now include only 1–8 TB of traffic, object storage is EU-only, and new customers face limited server availability |
| Fly.io | Possible, fiddly | UDP apps must bind the `fly-global-services` address and LiveKit binds `0.0.0.0` by default |
| Railway | No | No inbound UDP: media falls back to TCP and WHIP ingest (the OBS route) can't work |
| AWS ECS / GCP Cloud Run | No | ECS works with a UDP load balancer but is complex and bandwidth-expensive; Cloud Run is HTTP-only |

Placing each pool on its server uses swarm node labels. If Alchemy's `SwarmPool` doesn't expose placement constraints, run each pool as its own swarm (one per Droplet) sharing the same Postgres, or as plain `Docker.Container` runners per server. Confirm which in phase 1.

## Build plan

Build the game-agnostic platform first, so it works for any game with no module at all; then add game modules on top. Phases 1–5 contain nothing Smash- or detector-specific. The current site keeps running until phase 2 replaces it.

1. **Platform spikes.**
   - Infrastructure: an Alchemy stack with both servers, a two-pool Effect Cluster (one entity, one workflow), pool placement, LiveKit and Caddy, deployed from nothing.
   - Recording: five browsers plus a capture-card feed and a screen-share feed in a room, auto egress writing every track to the bucket from the real hosts' connections.
   - Backups: one full WAL-G restore drill.
   - Done when: each spike either works or has a decided fallback.
2. **Foundation.** Event store with UUIDs, run ids and idempotency keys, projection runner, BetterAuth (Discord, invites, roles), React app shell, the game-module interface with a "no module" default and a stub module. Port the viewer, clipper, share links and admin page.
   - Done when: the group logs in with Discord and uses the clip site as today, now on the new stack.
3. **Live room, feeds and recording.** `/live` page with LiveKit React components, capture-card and screen-share feeds, POV feeds, opt-in game feeds, Session entity, assembly workflow and previews. Manual "new match" and "Clip that!" buttons, so any game gets matches and markers.
   - Done when: a night of any game shows up as a session with matches and markers, with no OBS recording and no upload.
4. **Capture companion.** Tauri app that sets up and launches OBS with per-application audio, WHIP to Ingress.
   - Done when: a PC game night runs with every player's view recorded and no one touching OBS settings.
5. **Generic clips and highlights.** Highlight suggestions from markers, multi-feed layouts (pick POVs, side by side, picture-in-picture), the module hooks for highlight rules and clip layouts.
   - Done when: a night of any game produces suggested clips from its markers in any layout.
6. **Smash module.** Starts with its own spikes: run the detector on a real night recorded through LiveKit (feed quality is the big unknown), and test async Neon exports under load plus a deliberate native crash. Then the vision runner pool, offline detection with run supersession, modes, players, characters, stage, KOs, results-screen stats, "fix this match", stats projections, OpenSkill ratings, live detector and scoreboard.
   - Done when: last month's sessions are split into games, the stats pages match what people remember, and highlights are ready by the time the room closes.
7. **Face-follow clips.** Name-tag tracking, YuNet face crops, ffmpeg compositing, clip options.
   - Done when: a KO highlight renders in face-follow mode with all players' faces on their characters.
8. **Factorio module.** Server container, event-logging mod, World entity, POV highlights from deaths and milestones.
   - Done when: a Factorio night produces a world timeline and death highlights from each player's POV.

Later: a Discord message when a clip is ready, timed matches, per-track audio in the preview.

Phases 4 and 5 can run in parallel once phase 3 is done. Game modules need only phases 1–3 (Factorio benefits from the companion in phase 4). Factorio has no vision code, so it can go before Smash if you want the module interface tested sooner; face-follow (7) needs the Smash module.

## Risks and open questions

The biggest risk is the game feed's quality, because recordings, the detector and face-follow all depend on what makes it over one home upload.

**Risks**

| Risk | Effect | Mitigation |
| --- | --- | --- |
| Game feed bitrate or drops on a player's upload | Blurry HUD, misreads, gaps in recordings | OBS WHIP at a fixed bitrate; test upload headroom; detector tolerates short gaps |
| POV games need upload from every player | Players on weak connections drop out of the recording | Per-feed bitrate set by the companion; record what arrives; let a player opt out of POV |
| Effect v4 cluster, workflow and RPC modules are still under `effect/unstable` | API changes between releases | Pin versions; keep entity and workflow code thin, logic in plain functions |
| Alchemy 2.0 is in beta and tracks Effect release candidates | Breaking changes in deploy code | Pin versions; the stack file is small and easy to adjust |
| A crash in native code (ort / ONNX Runtime) kills a runner | Live detector restarts mid-session | Vision runners on the media server, away from the API and Postgres; async Neon exports only; Docker restarts the runner, and durable mailboxes and workflows resume; the offline pass is the source of truth |
| Shipping the Neon `.node` binary | Deploy works locally, fails on the server | Build for Linux x64 inside the vision pool's image |
| Companion app across Windows, macOS, Linux and OBS versions | Setup breaks for one friend | Support Windows first (most PC gamers); require OBS 30+; keep the browser screen-share path as a fallback |
| Screen-share and system audio | Echo of the room's voices; missing game audio | OBS per-application audio through the companion; system audio off by default |
| Module interface designed around one game | Second game doesn't fit | Keep the core vocabulary tiny; build a second module before calling the interface stable |
| Event schema changes over time | Old events no longer decode | Version every event schema; write upcasters instead of editing old events |
| No local backup recording | A server problem loses the night | Optional: keep OBS recording locally as a backup for the first months |
| Name tags hidden at times (zoom-ins, effects) | Face bubbles flicker | Hold the last position, fade after \~0.5 s; interpolate short gaps |
| KO credit in FFA / 2v2 | Wrong killer on some KOs | Results screen corrects totals; "fix this match" |
| Self-hosting LiveKit (TURN, ports, egress) | Connection issues for some friends | Follow LiveKit's self-hosting guide; test from each friend's network in phase 1 |

**Open questions**

- Who publishes the game feed: always the same person, or whoever hosts the arena that night?
- Browser or OBS WHIP for the game feed by default? Decide after a phase 1 quality test.
- Confirm Alchemy's Docker cluster support deploys through a remote SSH context (its docs show plain containers and swarms doing so, but not the cluster pools). Phase 1 spike.
- Which CPU-Optimized Droplet size for the media server? Measure in phase 1.
- Do guests need archive access, or only the live room?
- How long to keep originals before the lifecycle rule deletes them?

**Resolved**

- *Can Alchemy run LiveKit, Egress and Redis?* Yes: `Docker.Container` on the media server over SSH, LiveKit in single-UDP-port mode. No compose file.
- *How do vision entities stay on the vision runners?* Each runner pool is its own shard group: anything provided to the vision pool runs only there, and entities on different pools still call each other directly.
- *One server or two?* Two: app server and media server, so a native crash or a heavy render never touches the API or the database.
- *Which provider?* DigitalOcean NYC3 for Droplets and a new Spaces bucket (the old setup is left untouched), with custom Alchemy resources built on `@distilled.cloud/digitalocean`; backups at a second provider.
- *Recording consent?* Personal project: everyone is told up front, and anyone's media is removed on request. No consent flow is built.

## Sources

- [Alchemy: what is Alchemy](https://alchemy.run/what-is-alchemy/)
- [Alchemy: Effect Cluster](https://alchemy.run/cluster/)
- [distilled: Effect-native DigitalOcean SDK (@distilled.cloud/digitalocean)](https://github.com/alchemy-run/distilled/tree/main/packages/digitalocean)
- [Effect: Cluster Sharding (v4)](https://effect.website/docs/v4/api/effect/unstable/cluster/Sharding)
- [Neon: Rust native modules for Node](https://neon-rs.dev)
- [LiveKit: track egress](https://docs.livekit.io/transport/media/ingress-egress/egress/track/)
- [LiveKit: egress overview and auto egress](https://docs.livekit.io/server/egress)
- [LiveKit: self-hosting egress](https://docs.livekit.io/transport/self-hosting/egress/)
- [LiveKit: ingress (RTMP / WHIP)](https://docs.livekit.io/transport/media/ingress-egress/ingress/)
- [LiveKit Node SDK: VideoStream](https://docs.livekit.io/reference/client-sdk-node/classes/VideoStream.html)
- [Better Auth: JWT plugin](https://better-auth.com/docs/plugins/jwt)
- [SmashWiki: name tags in Ultimate](https://ssbwiki.com/Tag)
- [SmashWiki: damage meter / HUD](https://www.ssbwiki.com/HUD)
- [OpenCV: YuNet face detection](https://huggingface.co/opencv/face_detection_yunet)
- [ssbuframeanalyzer (characters, stocks, names from Ultimate frames)](https://github.com/aoirint/ssbuframeanalyzer)
- [SmashDataCollectorPython (stats from results screens)](https://github.com/Fran314/SmashDataCollectorPython)
- [pprct/smash-clips (current repo)](https://github.com/pprct/smash-clips)
- [Alchemy: Docker engines and contexts](https://alchemy.run/docker/engines-and-contexts)
- [Alchemy: Docker containers](https://alchemy.run/docker/containers)
- [Alchemy: Effect Cluster on Docker](https://alchemy.run/cluster/docker)
- [Alchemy: Effect Cluster runner pools](https://alchemy.run/cluster/pools)
- [DigitalOcean: bandwidth billing](https://docs.digitalocean.com/platform/billing/bandwidth/)
- [LiveKit: ports and firewall](https://docs.livekit.io/transport/self-hosting/ports-firewall/)
- [Railway: LiveKit template (no inbound UDP)](https://railway.com/deploy/livekit-server)
- [Fly community: LiveKit and the fly-global-services UDP bind](https://community.fly.io/t/running-livekit-livekit-server-livekit-sip-on-fly-the-fly-global-services-udp-bind-requirement-and-a-specific-fix/28316)
- [OBS: launch parameters](https://obsproject.com/kb/launch-parameters)
- [OBS: WHIP streaming guide](https://obsproject.com/kb/whip-streaming-guide)
- [Chrome: screen sharing controls (window picking, system audio)](https://developer.chrome.com/docs/web-platform/screen-sharing-controls)
- [Factorio: runtime events API](https://lua-api.factorio.com/latest/events.html)
- [Factorio: Events Logger mod](https://mods.factorio.com/mod/events-logger)
- [factoriotools/factorio Docker image](https://hub.docker.com/r/factoriotools/factorio)
