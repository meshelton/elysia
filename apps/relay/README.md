# The relay

The media half of a game night: a Node process on mediasoup that takes each person's camera, microphone and game feeds once, hands them to whoever asked to watch, and records every track. Beside it runs one GStreamer process, the live recorder, which the relay starts and restarts.

It knows no users. It lets in only what carries a token the site's API signed, opens only the rooms the API told it to open, and tells the API what happened with signed callbacks. Everything the three programs agree on is in one file, `packages/core/src/relay.ts` (D41); this service is built to it (D42).

## What it serves

| | |
| --- | --- |
| `wss://<relay>/v1/signal` | the room page's one WebSocket: fifteen requests, seven notifications |
| `POST`, `DELETE`, `PATCH /v1/whip` | OBS (and ffmpeg) over WHIP, with a feed's token as the bearer |
| `GET /v1/health` | not signed |
| `GET /v1/rooms`, `PUT` and `GET /v1/rooms/<room>`, `POST /v1/rooms/<room>/close`, `POST /v1/rooms/<room>/files`, `DELETE /v1/rooms/<room>/peers/<peer>` | the API's commands, each signed. `…/files` makes a closed room's files again from its packet log, whatever `recorded.json` says (D46) |
| one UDP and one TCP port (44444) | all media |

It sends `relay-started`, `track-started`, `track-ended`, `room-emptied` and `room-closed` to `<RELAY_API_URL>/api/webhooks/relay`, each until it is acknowledged.

## What it writes

In the media bucket, as `relayKeys` in the contract names them:

- `raw/<room>/pcap/<run>/000001.pcap`, ...: **the packet log, the record of the night.** Every RTP packet of every track as it arrived, a complete pcap file every two seconds. A relay that is killed loses what it had not yet uploaded, under two seconds.
- `raw/<room>/tracks/<track>.json`: what the log's ports mean, rewritten every 30 seconds.
- `live/<room>/<track>/<part>/00000.m4s`, ... and `index/<ms>.json`: **the live pieces**, for reading a time range while the night goes on, and their index in files of at most 150 pieces (five minutes), each named after the time its first piece starts at. Only the newest index file is rewritten, so what is written every two seconds stays the same size however long the night (D45). Each piece plays by itself. They start a second or two into a track and have a hole of a few seconds if the recorder dies.
- `raw/<room>/files/<track>.mp4`: each track as one fragmented MP4, made from the packet log when the API closes the room. It starts at timestamp zero and carries an index of its fragments (`sidx`) in front of the first, so a reader can seek in it over HTTP without fetching it all. A pause in the track (a mute, a camera off, media that stalled) is a gap of the same length in the file. A sound packet that never came (sound has no resending) is a lost frame of the same length in the file, which a player fills with its concealment, so the sound after it keeps its place against the picture (D46); a picture's lost packet damages its frame and leaves the frames after it alone in time. **A camera sent in two sizes (simulcast) is not recorded for its first moment, up to about 1.5 s (0.6 s to 1.5 s in the runs of D45 and D46):** the packet log waits until the full size arrives (four seconds at most, then it takes what there is), so the file opens at the full size (D45). The file starts at its first recorded frame, and `firstFrameAtMs` in `room-closed` is that frame's time, not the moment the camera was published; the site places the file by it, so nothing after that moment is out of place (D46). Live pieces start a moment later still.
- `raw/<room>/recorded.json`: the body of `room-closed`, written last.

## How it is put together

```
src/main.ts          settings, start, SIGTERM
src/http.ts          HTTP: commands (signature checked), WHIP, health, the socket's upgrade
src/signal.ts        the WebSocket: decode, answer
src/relay.ts         rooms, peers, tracks: the mediasoup objects and everything the contract asks
src/room.ts          who is in a room and who is told what (plain data)
src/tracks.ts        what a token allows; a track's facts and manifest (plain functions)
src/callbacks.ts     the callbacks' queue and retry
src/sdp.ts           the WHIP SDP bridge (plain functions)
src/packetLog.ts     the pcap log, its uploads, the "a packet never came" watcher
src/liveRecorder.ts  starts, restarts and instructs the recorder; uploads its pieces
src/liveIndex.ts     a track's index of live pieces (plain data)
src/convert.ts       packet log -> one file per track, streaming
src/packets.ts       ordering and timing of a track's packets (plain functions)
src/opus.ts          an Opus packet's length; lost frames for packets that never came
src/sidx.ts          the fragment index put into each file
src/finish.ts        a closed room: manifests in, files and recorded.json out
src/s3.ts            the S3 calls, signed by hand
recorder/recorder.py the GStreamer recorder: a pipeline per track
```

Three processes however many tracks there are: Node, mediasoup's worker, the recorder. While a room is being closed there is also one short-lived `gst-launch-1.0` per track being converted.

**Live pieces reach the bucket through Node, not through GStreamer.** The spike used GStreamer's S3 sink, which cannot make a request as shipped and had to be built with a patch. Here the recorder writes each piece to a spool directory (`multifilesink`), says so when the file is closed, and the relay uploads it with the same S3 code that uploads the packet log, then deletes it. One S3 client instead of two; no patched plugin; storage that hangs or fails does not stall a pipeline; and it is plain S3 with path-style addresses, so MinIO, Spaces and R2 look the same. The price is that a piece is uploaded when the next one begins, about two seconds later than before.

## Settings

Exactly the contract's (`RELAY_ENV`):

| Variable | |
| --- | --- |
| `RELAY_SECRET` | shared with the API, at least 32 characters |
| `RELAY_API_URL` | the API's origin, for callbacks |
| `RELAY_HTTP_PORT` | 8787 |
| `RELAY_MEDIA_PORT` | 44444, UDP and TCP |
| `RELAY_LISTEN_IPS` | addresses media is listened for on, comma separated (default `127.0.0.1`) |
| `RELAY_ANNOUNCED_ADDRESS` | the public address offered to clients; needed when listening on `0.0.0.0` |
| `RELAY_S3_ENDPOINT`, `RELAY_S3_REGION`, `RELAY_S3_BUCKET`, `RELAY_S3_ACCESS_KEY`, `RELAY_S3_SECRET_KEY` | the media bucket, the one the API reads |

The relay refuses to start, saying everything that is wrong, when one is missing or bad. Beyond the contract, for tests and tuning only: `RELAY_SPOOL_DIR` (where live pieces wait, `/var/spool/relay` in the image), `RELAY_RECORDER=off` (no live recorder; health says `off`), `RELAY_RECORDER_BASE_PORT` (47000; the local UDP ports the recorder listens on), `RELAY_RECORDER_CMD`, `RELAY_DEBUG=1` (serves a signed `GET /v1/debug/stats` for the test scripts).

A close of a room first ends any upload in parts that an earlier close of the same room left unfinished (the relay died while making the files): such parts are stored, and paid for, without belonging to any object. A room that is never closed again keeps them. What clears those (D46):

- **The development MinIO** cannot be given a rule for it: its lifecycle rules have no `AbortIncompleteMultipartUpload` (`mc ilm import` with one is refused as not valid against the schema). It clears them by itself instead: `mc admin config get local api` shows `stale_uploads_expiry=24h`, looked at every 6 hours (`stale_uploads_cleanup_interval`). Nothing to set.
- **DigitalOcean Spaces** takes a bucket lifecycle configuration over the S3 API (`PutBucketLifecycleConfiguration`) with a rule `{"ID": "abort-unfinished-uploads", "Status": "Enabled", "Filter": {"Prefix": ""}, "AbortIncompleteMultipartUpload": {"DaysAfterInitiation": 1}}`. It belongs in the stack that creates the bucket (`infra/`, not changed here); until then, set it once by hand.
- **Cloudflare R2** has the same as an object lifecycle rule ("abort incomplete multipart uploads"), and applies one of seven days to every bucket unless told otherwise; a day is enough here.

The Spaces and R2 rules are from their documentation and were not tried here.

On SIGTERM it stops taking requests, writes every track's manifest, lets the recorder finish its pieces, flushes the packet log and exits. The night is not closed by that: the API closes it, and the next relay makes the files.

## Running it on this machine

Docker is all it needs (Linux: the containers use the host's network).

```
apps/relay/scripts/dev.sh up      # builds the image the first time (about five minutes), starts the relay and a MinIO
apps/relay/scripts/dev.sh logs
apps/relay/scripts/dev.sh down
```

`up` prints the settings to give the API. With the defaults:

```
LIVE_BACKEND=relay
RELAY_PUBLIC_URL=http://127.0.0.1:8787
RELAY_INTERNAL_URL=http://127.0.0.1:8787
RELAY_SECRET=development-relay-secret-0123456789abcdef
```

and the bucket `relay` on the MinIO at `http://127.0.0.1:9100` (keys `relaydev` / `relaydev-secret`). The relay sends callbacks to `http://127.0.0.1:3000` unless `RELAY_API_URL` says otherwise.

To use the API's own address, secret and bucket instead, set them before `up`:

```
RELAY_API_URL=http://127.0.0.1:3000 RELAY_SECRET=<the API's> \
RELAY_S3_ENDPOINT=http://127.0.0.1:9000 RELAY_S3_BUCKET=<bucket> RELAY_S3_ACCESS_KEY=<key> RELAY_S3_SECRET_KEY=<secret> \
  apps/relay/scripts/dev.sh up
```

With `RELAY_S3_ENDPOINT` set no MinIO is started; the bucket must exist. Other variables: `RELAY_HTTP_PORT`, `RELAY_MEDIA_PORT`, `RELAY_MINIO_PORT`, `RELAY_LISTEN_IPS`, `RELAY_DEV_NAME` (the containers are `<name>` and `<name>-minio`, default `sc-relay-dev`), `RELAY_DEV_MOUNT=1` (run this checkout's sources in the image, no rebuild after an edit). `up` refuses to start on a port that is in use.

## Tests

Unit tests are in `test/` and run with the workspace's vitest (`pnpm check` from the root).

Real runs, each against a relay started by `dev.sh`, with a stand-in for the API (`scripts/lib.ts`), people in headless Chromium on a test page (`test-page/`: a test client only, not the room page), and ffmpeg over WHIP. `scripts/test-env.sh` gives them ports and container names of their own (`sc-relay-test`, 18787, 45444, MinIO on 19100, the stand-in API on 18790).

```
apps/relay/scripts/assets.sh                         # test media, into apps/relay/.tools (needs the footage file)
pnpm --filter @smash-clips/relay bundle-page
cd apps/relay
scripts/test-env.sh scripts/dev.sh up
scripts/test-env.sh node scripts/stories.ts all      # or one of: loss night reload replace feed pause recorder-kill relay-restart sigterm api-down
scripts/test-env.sh node scripts/stories.ts seek     # four minutes: a long file, read by seeking over HTTP
scripts/test-env.sh node scripts/stories.ts obs      # a real OBS driven by the companion (needs its image and binaries)
scripts/test-env.sh node scripts/measure.ts          # CPU and memory of a five-person night
scripts/test-env.sh scripts/dev.sh down
```

Each story prints a line per check and exits with the number that failed. They need `ffmpeg` (with the WHIP output), `ffprobe`, `python3` and `/usr/bin/chromium` (or `CHROMIUM=<path>`) on the host.

## The image

`apps/relay/Dockerfile`, built from the repository root: Node 26 on Debian 13, mediasoup's prebuilt worker, GStreamer 1.26.2 with the eight plugins used, and `isofmp4mux` built from gst-plugins-rs 0.15.4 (Debian does not package it). 573 MB, of which the Node base image is 356. Pinned: base images by digest, Debian packages by a dated snapshot of the archive, the Rust crates by `docker/gst-plugins-rs-0.15.4.Cargo.lock`, npm packages by the lockfile.
