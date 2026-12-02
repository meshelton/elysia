# Running it

## On your own machine

Everything runs locally, including a real LiveKit that records to a local bucket. Needs Docker, Node 26, pnpm, ffmpeg and (for the walkthroughs) Chromium.

```sh
pnpm install
scripts/dev-services.sh up        # Postgres and a bucket; writes .env.dev
scripts/dev-services.sh live      # LiveKit, Egress, Ingress and Redis; adds to .env.dev
set -a; source .env.dev; set +a
node apps/server/src/app/main.ts  # the API, port 3000
pnpm --filter @smash-clips/web dev   # the site, http://localhost:5173
```

Sign in as `admin@example.com` with the password in `.env.dev`. Without the `live` step the site works and the Live page says the room is off.

- `node apps/server/src/app/seed.ts --title "Test night"` makes a ready session from generated video.
- `node apps/server/src/app/seed-smash.ts` makes a Smash night (D34): a ten-minute recording, six games reported through the detector's entry point, a live run and the offline run that replaces it. It takes about two minutes, mostly encoding. `--stage live` stops after the live run and prints the session id; `--stage offline --session <id>` adds the rest.
- `node apps/web/e2e/smash.mjs` walks the Smash pages against a night seeded with `--stage live`: the games, a fix that changes the stats, "who is this?", the offline run, a KO made into a clip. It runs the seed's second stage itself, so it needs the server's environment.
- `node apps/web/e2e/site.mjs` walks the viewer, clipper, admin page, invites and share links in Chromium.
- `node apps/web/e2e/live.mjs` runs a whole night: join, game feed, match, "Clip that!", stop, assembly, playback.
- `node apps/web/e2e/live-two.mjs` puts two people in the room.
- `node apps/web/e2e/obs-feed.mjs` goes live with OBS (D29), with ffmpeg 8 or newer standing in for OBS and the script for the desktop companion: link, trade-in, a stream over WHIP, the feed in the room, the recording in the session.
- `scripts/dev-services.sh down` stops everything and deletes its data.

To send a feed by hand the way OBS does, press **Go live with OBS** on the Live page, copy the code out of the "Open the companion again" link, and trade it in. Locally the WHIP address is `http://127.0.0.1:8085/w`.

```sh
curl -s -H 'content-type: application/json' -d '{"code":"<code>"}' http://localhost:5173/api/companion/feeds
ffmpeg -re -f lavfi -i testsrc2=size=1280x720:rate=30 -f lavfi -i sine=sample_rate=48000 \
  -c:v libx264 -profile:v baseline -bf 0 -g 60 -pix_fmt yuv420p -b:v 3000k -c:a libopus -ac 2 \
  -f whip -authorization <streamKey> <whipUrl>
```

**The clip renderer** (D33). Locally clips are rendered in the API process. To send them through the renderer instead, run it and point the API at it before starting the API:

```sh
PORT=8097 RENDER_TOKEN=dev-token RENDER_ALLOW_LOCAL=1 node apps/renderer/src/main.ts
export RENDERER_URL=http://127.0.0.1:8097 RENDERER_TOKEN=dev-token
```

The renderer prints a line when each render starts and ends, and the API logs `clip rendered by the renderer`. Stop the renderer and the next clip is rendered in the API process, with a warning in the API's log. The same from its image: `docker build -f Dockerfile.renderer -t renderer .`, then `docker run --rm --network host -e PORT=8097 -e RENDER_TOKEN=dev-token -e RENDER_ALLOW_LOCAL=1 renderer` (host networking so it can reach the local bucket).

**The match workflow** (D39). `export MATCH_WORKFLOW=on` before starting the API, and every match that ends from then on gets a clip of the whole match and one of each of its first five highlights, made by the system. `node apps/server/src/app/seed-smash.ts` with the API running shows it: seven runs and nineteen clips in about half a minute.

**The live room on the relay** (D40 to D45). LiveKit runs the live room unless the API is told otherwise. A whole night on the media relay (`apps/relay`) instead, on this machine:

```sh
scripts/dev-services.sh up
scripts/dev-services.sh relay        # instead of "live": the API's settings, and the relay itself from its image
set -a; source .env.dev; set +a
node apps/server/src/app/main.ts     # the API, port 3000
pnpm --filter @smash-clips/web dev   # the site, http://localhost:5173
```

The first `relay` builds the relay's image, which takes about five minutes. It starts the relay (container `sc-relay-dev`, HTTP on 8787, media on UDP and TCP 44444) with the API's secret, the API's address for its callbacks and the API's own bucket; `apps/relay/scripts/dev.sh logs` follows its log, and `scripts/dev-services.sh down` stops it with everything else. Sign in, open the Live page in two browsers, join, add a game feed, press **Stop for the night**; the session is in the list about twenty seconds later. The walkthroughs do the same, and fail unless the site really runs on the relay:

```sh
node apps/web/e2e/live-two.mjs --backend relay           # two people
node apps/web/e2e/live.mjs --backend relay --feeds 2     # a whole night, to a clip from the recordings
node apps/web/e2e/obs-feed.mjs --backend relay           # "Go live with OBS", with ffmpeg as OBS
node apps/web/e2e/relay-hard.mjs                         # what a quiet night never meets; about ten minutes
```

`relay-hard.mjs` runs eleven nights that go wrong on purpose: a dropped socket, a reload, a second tab, everyone leaving, the night stopped while someone's socket is down, the relay killed, the recorder killed, media stalling for twenty seconds, a change of camera, a screen share. It kills, freezes and restarts the relay's container, and wants two settings more: `RELAY_DEBUG=1` in front of `scripts/dev-services.sh relay`, and `RELAY_EMPTY_ROOM_SECONDS=20` in front of the API. Its header lists the scenarios; name some to run only those.

A real OBS, driven by the companion in Docker (D30), into the same night. The link is what **Go live with OBS** hands out; from a terminal, signed in as in "Durable work" below:

```sh
curl -s -b jar -H 'content-type: application/json' -H "origin: $BASE_URL" -d '{"label":"Test Game"}' $BASE_URL/api/live/obs-feeds   # {"link":"smashclips://feed?…"}
SC_COMPANION_NETWORK=host companion/docker/run.sh site '<link>' 40
```

`SC_COMPANION_NETWORK=host` puts the container on this machine's network, where the local site and relay listen. The feed's recording must hold the 440 Hz game tone and not the 1000 Hz "room voices" tone, and the run fails when the companion saw OBS's picture black, missing or standing still (D46). `SC_COMPANION_IMAGE=<name>` builds and uses an image of another name, for a second checkout.

The API's settings, which `relay` writes into `.env.dev`:

| Setting | What it is |
| --- | --- |
| `LIVE_BACKEND=relay` | Which media server runs the room. Unset or `livekit` is LiveKit. Anything else and the API refuses to start. |
| `RELAY_PUBLIC_URL` | The relay as browsers and OBS reach it, an origin with no path. The room page is sent to `ws(s)://…/v1/signal`, OBS to `…/v1/whip`. |
| `RELAY_INTERNAL_URL` | The relay as the API reaches it for commands. The public address when unset. |
| `RELAY_SECRET` | Shared with the relay, 32 characters or more. The API refuses to start without it when the relay is chosen. |
| `RELAY_EMPTY_ROOM_SECONDS` | Not written; for trying things out. How long a room may stay empty before its night is ended. Unset, five minutes. |

- `scripts/dev-services.sh relay http://127.0.0.1:8788` runs the relay on another port. `RELAY_START=0` in front writes the settings only, for a relay that is run some other way; it then needs the same `RELAY_SECRET`, `RELAY_API_URL=http://127.0.0.1:3000` and the bucket of `.env.dev` in its `RELAY_S3_*` settings. `RELAY_MEDIA_PORT`, `RELAY_DEV_MOUNT=1` (run this checkout's sources in the image, no rebuild after an edit) and `RELAY_DEBUG=1` in front are passed on to `apps/relay/scripts/dev.sh`.
- `GET /api/live` says `available` once the relay's `/v1/health` answers. The API starts whether or not the relay is up, and looks at the relay's rooms when either of them starts. If joining answers 503 while the relay is up, the API's log says which command the relay refused; a 401 there means the two secrets differ.
- Three more kinds of durable run show under `/api/admin/workflows` (below): `RelayEmptyRoom` (a room that emptied is closed after the wait), `RelayRoomClose` (a close is asked for again every minute until the relay has reported the room's files) and, as before, `SessionAssembly`, which on the relay waits for that report.
- With `MATCH_WORKFLOW=on`, a match ended with **End match** during the night is cut from the relay's live pieces seconds later (the workflow looks again after 2, 3, 5, 10 … seconds while the pieces do not cover it yet), while the night goes on, to `sessions/<session>/matches/<match>.mp4` in the bucket, and recorded as `MatchCutMade` (D46). The room page lists the night's ended matches under "Tonight's matches" with a **Play** button, and the session page offers the same while the night is not assembled yet. The match gets its clip as before once the night is assembled; the cut stays. `node apps/web/e2e/live.mjs --backend relay --match-cut` checks both pages.
- What a night leaves in the bucket: `raw/<session>/` (the packet log, the manifests, and after the stop `files/<track>.mp4` and `recorded.json`), `live/<session>/` (the live pieces and their index) and, once assembled, `sessions/<session>/`.

**The Smash detector, connected** (D47). Off unless switched on. With the relay stack above, build the detector and the live decoder's image once:

```sh
(cd crates/smash-detect && cargo build --release)
docker --context default build -t sc-live-decoder -f packages/vision/live/Dockerfile .   # GStreamer's RTP and decoders, about two minutes
```

and add to `.env.dev` before starting the API (the quotes matter: `.env.dev` is read by the shell):

```sh
DETECTORS=smash=<checkout>/crates/smash-detect/target/release/smash-detect
DETECTION_LIVE=on                 # the game feed is watched while the night is on (relay only)
DETECTION_OFFLINE=on              # an assembled night is watched again, and that run replaces the live one
NIGHT_MODULE=smash                # nights started by the room are Smash nights; a night of no game runs no detector
DETECTION_DECODER="docker --context default run --rm -i --network host sc-live-decoder"
MATCH_WORKFLOW=on                 # optional: each ended match is cut from the live pieces during the night
```

`DETECTION_DECODER` is only needed where the machine's own GStreamer lacks the RTP elements or the H.264 and Opus decoders (this one does); unset, the API runs `python3 packages/vision/live/decode.py` itself. The API's log says `live detection <session>: watching "<feed>"` when a game feed is being watched, the decoder's and the detector's lines after it, and `the run stopped … starting again in N s` when one of them died. A night's game feed must be published as a game feed with its sound (OBS through the companion, or `ffmpeg … -f whip`); the first one published is watched.

- `POST /api/admin/sessions/<session id>/detect` (admin, body `{}` or `{"moduleId":"smash"}` for a night of no game) runs the offline pass on a night assembled before it was switched on, or again: a second request is a new run that replaces the first. It shows under `/api/admin/workflows` as `SessionDetection`.
- `node apps/web/e2e/smash-live.mjs --site <site> --from 5650 --seconds 1209 --kill-at 600 --api-pid <API's pid> --out <dir>` is the whole night end to end with a stretch of the real recording (it says it skipped when the footage is not on this machine): a person in the room, the feed over WHIP in real time, matches during the night, the detector killed in a game, the stop, assembly, the offline pass, the Smash pages, and the games against what is known. `report.txt` in `--out` is the table.
- The real night against what is known, through the rules and `Detection.observe` on Postgres, for both passes (about seven minutes; skipped without the footage): `SMASH_FOOTAGE=~/.local/share/smash-clips-footage/2026-11-30-3s pnpm vitest run apps/server/test/smashRealNight.test.ts`. `SMASH_OFFLINE_OBSERVATIONS` and `SMASH_LIVE_OBSERVATIONS` (JSON lines saved from `smash-detect`) make it take seconds.

`pnpm check` runs the pin check, the typecheck and every test. It needs Docker for one throwaway Postgres.

### The relay by itself (D42)

The relay also runs without the site, from the same image, with a MinIO of its own:

```sh
apps/relay/scripts/dev.sh up      # the relay (port 8787, media on 44444) and its MinIO (9100); the first run builds the image
apps/relay/scripts/dev.sh down
```

`up` prints the four settings the API needs and the bucket it writes to; `apps/relay/README.md` has every variable. It refuses to start on a port that is taken. After changing anything under `apps/relay` or `packages/core`, `apps/relay/scripts/dev.sh build` makes the image again.

The relay's own real-run tests need no API: `cd apps/relay`, then `scripts/assets.sh`, `pnpm bundle-page`, `scripts/test-env.sh scripts/dev.sh up` and `scripts/test-env.sh node scripts/stories.ts all`. They use their own ports and container names (`sc-relay-test`), so they can run beside the stack above.

## Durable work: what is running, stuck or failed

Clip rendering, session assembly and the match workflow are workflows the API runs itself and keeps in Postgres (D39). They go on by themselves after a restart; there is nothing to run at start-up. An admin can see and steer them (there is no page for it yet). Signed in as an admin, with the session cookie in a jar:

```sh
curl -s -c jar -H 'content-type: application/json' -H "origin: $BASE_URL" \
  -d '{"email":"admin@example.com","password":"<password>"}' $BASE_URL/api/auth/sign-in/email
curl -s -b jar $BASE_URL/api/admin/workflows                                         # runs and triggers
curl -s -b jar -X POST $BASE_URL/api/admin/workflows/SessionAssembly/<executionId>/resume
curl -s -b jar -X POST $BASE_URL/api/admin/workflows/SessionAssembly/<executionId>/restart
curl -s -b jar -X POST $BASE_URL/api/admin/workflows/ClipRender/<executionId>/abandon
```

- A run is `running` (a step is at work, or the server is down), `waiting` (for a timer or another run), `failed` (a step failed; it waits for you), `done` or `abandoned`. `detail` is how it ended or why it failed; `lastStep` is where it is.
- **resume** continues a failed run from its failed step. Use it when the trouble has passed: storage was away, the database could not be written.
- **restart** starts the job again from its first step as a new run. Use it when continuing would only fail the same way ("none of the session's recordings could be read").
- **abandon** ends a run at its next step. An abandoned clip is recorded as failed.
- **Assemble a session again** (D46), after something about its recordings changed: **Assemble again** on the admin page's storage list, or `curl -s -b jar -X POST $BASE_URL/api/admin/sessions/<id>/reassemble`. Only an assembled session. Every recording is measured again and every preview made again, as a `SessionReassembly` run in the list above, and the result is recorded as `SessionReassembled`; markers, matches and clips stay as they are.
- **On the relay, make a night's files again from its packet log** (D46), for example after a fix to the converter: `curl -s -b jar -X POST $BASE_URL/api/admin/sessions/<id>/remake-files` (204; 400 while the night is on or on LiveKit, 503 when the relay is away). The relay makes them in the background (its log says "making its files again"; seconds for a short night, about 25 s for half an hour) and writes `recorded.json` anew; then assemble the session again, which takes the new first and last frames from `recorded.json`.
- `triggers` shows how far each trigger has read the event log (`position`) against its end (`head`). One that stays behind cannot start its workflow: look in the API's log for `trigger <name> will try again`.

The same list with psql, when the API is down:

```sql
select substr(m.entity_type, 10) as workflow, m.entity_id as execution_id, m.payload as subject,
       case when r.payload is null then 'running'
            when r.payload::json #>> '{value,_tag}' = 'Suspended'
              then case when r.payload::json #>> '{value,failed}' = 'true' then 'failed' else 'waiting' end
            when r.payload::json #>> '{value,exit,_tag}' = 'Success' then 'done'
            else 'abandoned or failed' end as status,
       coalesce(r.payload::json #>> '{value,exit,value}', r.payload::json #>> '{value,cause}') as detail,
       (select a.payload::json ->> 'name' from workflow_engine_messages a
         where a.entity_type = m.entity_type and a.entity_id = m.entity_id and a.tag = 'activity'
         order by a.id desc limit 1) as last_step,
       to_timestamp(((m.id >> 22) + 1735689600000) / 1000.0) as started_at
from workflow_engine_messages m
left join workflow_engine_replies r on r.request_id = m.id and r.kind = 0
where m.tag = 'run' and m.entity_type like 'Workflow/%' and m.entity_type <> 'Workflow/-/DurableClock'
order by m.id desc limit 50;

select * from workflow_triggers;
```

The tables are `workflow_engine_*` (the engine's, created and migrated by Effect when the API starts) and `workflow_triggers` (ours). Do not edit them by hand: use the three actions.

## A game night on the real site

The stack is in `infra/`. It costs money while it is up, so nothing here runs by itself.

1. `pnpm stack:up` in `infra/` creates both servers, or adds the media server to a stack that was left with only the app server. Allow about ten minutes.
2. `source infra/scripts/site-env.sh` prints the site's address and the first admin's sign-in.
3. Everyone opens the Live page and joins. Recording starts with the first camera, microphone or game feed. A PC game goes in with **Go live with OBS**, which needs the desktop companion (`companion/`) installed on that PC.
4. An admin presses **Stop for the night**. The session appears in the list a few minutes later.
5. `pnpm stack:media-off` removes the media server and keeps the site. `pnpm stack:down` removes everything, including the recordings bucket (D17).

Clips are rendered in a MicroVM that the same deploy creates and that costs nothing while paused (D22, D33). `SC_RENDERER=off` in front of any of the deploy commands removes it, and the site renders clips itself. In the API's log, `clip rendered by the renderer` is a clip made there and `Rendering in this process instead` is one that fell back.

Wait for the session to show as ready before step 5: the assembly workflow (D39) finishes a night whose media server has gone, but only from recordings that were already uploaded.

## The vision library

Detectors (the code that will find a game's start, end and events in a feed's picture and sound) are Rust, in `crates/vision`, loaded into Node as a native addon by `packages/vision` (D35). The addon is **not** built by `pnpm install`: everything else, `pnpm check` included, works without Rust, and the vision tests then show as skipped with the reason in their names.

```sh
pnpm --filter @smash-clips/vision build:native   # needs Rust 1.94 or newer; writes packages/vision/native/
(cd crates/vision && cargo test)                 # the Rust side alone
pnpm check                                       # now runs the vision tests too (they also need ffmpeg)
```

Run the build again after changing anything in `crates/vision`. The measurements behind D35 can be repeated; each prints tables to paste into `docs/spikes/vision-neon.md`:

```sh
pnpm --filter @smash-clips/vision spike:crash      # native crashes, and what the caller sees
pnpm --filter @smash-clips/vision spike:boundary   # what handing over a frame costs
pnpm --filter @smash-clips/vision spike:load       # several feeds at once; memory; add `hour` for an hour of recording
pnpm --filter @smash-clips/vision spike:image      # builds the worker's Docker image, checks it, removes it
```

The load script keeps its generated recordings (several GB with `hour`) in `packages/vision/.spike`; delete that folder when done.

## The capture companion

The desktop app that puts a game on air through OBS (D30) is in `companion/`. It is Rust, built with cargo, and separate from the pnpm workspace. Building the window needs Rust 1.92 or newer and, on Linux, `webkit2gtk-4.1`.

```sh
cd companion
cargo test                                   # everything, against a fake site and a fake OBS
cargo build                                  # the library, companion-cli and the window
target/debug/companion-cli find-obs          # what it can see of OBS; changes nothing
target/debug/companion-cli go-live --link 'smashclips://feed?…' --window Factorio
target/debug/companion-cli sound             # Linux: which applications are playing sound
target/debug/smashclips-companion 'smashclips://feed?…'    # the window
docker/run.sh                                # a real OBS in Docker, to a fake WHIP endpoint
docker/run.sh live                           # the same, properly live into a LiveKit Ingress,
                                             # with the sound that arrives recorded and checked
docker/run.sh live plugin                    # the same with OBS's PipeWire audio plugin installed
```

**The game's sound on Linux** (D32). The feed carries the game's sound and nothing else, with nothing to set up in OBS or in the sound settings. It needs `pactl` (package `libpulse` or `pulseaudio-utils`) and PipeWire's PulseAudio server or PulseAudio; `xprop` helps it tell which application a window belongs to. While a feed is live there is a sound device called `smashclips_game` with the game on it; it goes away when the feed stops, and the next start of the companion removes it if the last one crashed.

- `go-live --no-audio` sends picture only.
- `go-live --audio-app NAME` names the application whose sound to send, when the companion does not find it from the window. `companion-cli sound` lists the names. While live, the command line and the window both list them to pick from if nothing was found.
- With the OBS plugin obs-pipewire-audio-capture installed, the companion uses that and moves nothing.

**The game's picture** (D46). After a window is picked, and every two seconds while live, the companion looks at what OBS is sending (the capture's size and a small screenshot of the scene) and says when the picture is missing or black: `picture: none` or `picture: black` on the command line, a note in the window. On Linux under X11, when OBS's window capture has no picture at all (OBS's log then says "Cannot create EGLImage": its window capture needs `EGL_KHR_image_pixmap`, which a machine with only Mesa's software renderer, such as the Docker test's, lacks), the companion swaps it for OBS's screen capture cut down to where the window is, and moves the cut when the window moves; the game must then stay in front. The Docker tests fail on a picture that is black, missing or frozen.

- `SMASHCLIPS_COMPANION_TRACE=1` prints each request to OBS (names only, never keys).
- `smashclips-companion --register` makes this copy the handler for `smashclips://` links without installing it.
- `target/debug/examples/fake_site 18080` (after `cargo build --examples`) is a stand-in site that prints a link to try.

**An installer.** On the system the installer is for: install Rust, then

```sh
cargo install tauri-cli --version '=2.13.0' --locked
cd companion/app
cargo tauri build
```

On Windows this makes an NSIS `.exe` (and an `.msi`) under `companion/target/release/bundle/`, and the installer registers the `smashclips://` scheme. It is not code-signed, so Windows shows a SmartScreen warning. On Linux it makes a `.deb`, `.rpm` and AppImage. None of the Windows or macOS side has been run yet; D30 and D32 list what is untested.
