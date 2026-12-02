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

`pnpm check` runs the pin check, the typecheck and every test. It needs Docker for one throwaway Postgres.

## A game night on the real site

The stack is in `infra/`. It costs money while it is up, so nothing here runs by itself.

1. `pnpm stack:up` in `infra/` creates both servers, or adds the media server to a stack that was left with only the app server. Allow about ten minutes.
2. `source infra/scripts/site-env.sh` prints the site's address and the first admin's sign-in.
3. Everyone opens the Live page and joins. Recording starts with the first camera, microphone or game feed. A PC game goes in with **Go live with OBS**, which needs the desktop companion (`companion/`) installed on that PC.
4. An admin presses **Stop for the night**. The session appears in the list a few minutes later.
5. `pnpm stack:media-off` removes the media server and keeps the site. `pnpm stack:down` removes everything, including the recordings bucket (D17).

Clips are rendered in a MicroVM that the same deploy creates and that costs nothing while paused (D22, D33). `SC_RENDERER=off` in front of any of the deploy commands removes it, and the site renders clips itself. In the API's log, `clip rendered by the renderer` is a clip made there and `Rendering in this process instead` is one that fell back.

Wait for the session to show as ready before step 5: the sweep (D27) finishes a night whose media server has gone, but only from recordings that were already uploaded.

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
