# Spike 3: recording

2026-11-30. Status: **works.** Auto egress recorded every published track to the new bucket as its own file, with the right codecs, and the signed webhooks arrived. Three things were not verified and are listed under "What didn't".

The stack was destroyed at the end, which also deleted the test recordings.

## What was built

- **Bucket:** the stack creates a Spaces bucket in NYC3 and a key limited to it (two new custom resources, `SpacesBucket` and `SpacesKey`).
- **API** (`infra/src/Api.ts`, logic in `apps/server/src/livekit/`):
  - `POST /token` returns a LiveKit token and creates the room with auto egress set.
  - `POST /webhooks/livekit` verifies LiveKit's signature and records each event once.
- **Page** (`apps/web`): joins a room with a token and publishes a camera, a microphone and a screen share.
- **Test tools** (`apps/web/spike/`): `drive.mjs` runs real Chromium participants; `verify.mjs` downloads the room's files and checks them against the webhooks.

## The main run

Three Chromium participants in one room for 50 seconds, nine tracks:

| Participant | Camera and mic | Screen share | Connection |
| --- | --- | --- | --- |
| sam | Chromium's fake devices | Chromium's fake capture | UDP direct, port 7882 |
| alex | Generated picture and beeps | Its real browser tab | UDP direct, port 7882 |
| rita | Generated picture and beeps | Its real browser tab | Forced through TURN (UDP 443) |

The generated picture and the page both carry a machine-readable time stamp, so a recorded frame says when it was drawn.

## What worked

| Check | Result |
| --- | --- |
| Join and publish | All three published camera, mic and screen share with a token from the API |
| Single UDP port | Media went to port 7882 on the media server, which settles the item left open in spike 2 |
| TURN | A participant forced to relay connected through the embedded TURN server on 443/UDP and was recorded like the others |
| One file per track | 9 tracks published, 9 media files in the bucket, all `EGRESS_COMPLETE`, each file's size equal to the size Egress reported |
| Paths | `raw/<room>/<participant>/<source>-<track id>-<start>.<ext>` |
| Codecs | H.264 camera as MP4, VP8 screen share as WebM, audio as stereo Opus in OGG at 48 kHz, as DESIGN.md says |
| Durations | Each file's length matches the reported start and end to within 0.07 s |
| Start timestamps, video | For the stamped tracks, reported start plus position in the file matches the time drawn into the frame: median difference 9 to 43 ms for cameras and 24 to 37 ms for screen shares, the relayed participant included. That difference contains the network and encoding delay |
| Webhooks | `track_published` (9), `egress_started` (9), `egress_updated` (18) and `egress_ended` (9) all arrived with valid signatures |
| Webhook security | Against the live API: a replayed event is recorded once; a changed body, a wrong secret and a missing signature each get 401 |
| CPU | With nine tracks recording, LiveKit used about 0.2 of a core and Egress about 0.35, on the 4-core shared Droplet |

`pnpm check` passes: 49 tests in 8 files, covering tokens, the auto egress setting, webhook verification and deduplication, and the time stamp encoding.

## Findings that change the plan

- **Cameras must publish at a fixed resolution.** A normally published camera's recording changed size five times in 15 seconds and had decode errors. With `maintain-resolution` it was 1280x720 from the first frame with none (D16).
- **Egress's default CPU reservation is far too high for track recording.** At the default, three of nine recordings started 16 seconds late. At `track_cpu_cost: 0.2`, all nine started together (D15).
- **Recording starts about 3 seconds after a track is published.** That is Egress starting up, and it applies to every track. The first seconds of each track are not recorded.
- **A track that never sends media gets no file.** Its egress ends as `EGRESS_ABORTED` ("Stop called before pipeline could start"). The assembler has to expect published tracks with no recording.
- **The shared 4-core Droplet is more than enough for track recording.** This weighs toward staying in NYC3 on shared CPU for D8, though vision work in phase 6 is the larger load and is not measured yet.
- **Microphones arrive as `audio/red`** (Opus with redundancy), not `audio/opus`. The recorded file is Opus in OGG either way.

## What didn't

- **Audio start timestamps were not checked against a clock.** The generated beeps were meant to mark wall-clock seconds, but they come 0.86 s apart in the recordings, with and without DTX, so the generator is at fault and cannot be a reference. Audio file lengths match the session, so the starts are at least not grossly off. A clap test with real microphones should settle it in phase 3.
- **Generated audio in headless Chromium produced files about 4.5 s longer than the session.** In visible windows the lengths were right. I did not find the cause; it looks like the headless audio clock, not Egress.
- **ICE over TCP (7881) was not exercised.** The port is open and LiveKit listens on it, but no test forced a client onto it.
- **Real cameras, microphones and screens were not used.** Chromium's fake devices and a tab capture stand in for them. Chromium's fake-device flags also replace a screen share with a test pattern, which cost me a run before I noticed: two real tab shares sent no frames until the fake permission flag was removed for those participants.
- **This is the minimal version of the spike.** DESIGN.md's version (five browsers, a capture card and a screen share, from the real hosts' connections) is still to do with your friends.

## Divergences from DESIGN.md

In `docs/DECISIONS.md`: D14 (file paths), D15 (Egress settings), D16 (fixed-resolution cameras), D17 (the bucket, emptied on destroy for now), D18 (spike shortcuts: an access key instead of accounts, in-memory webhook keys, a plain TypeScript page).

## Recommended next

1. **Spike 4 (backup).** It needs credentials for a bucket at a second provider, Cloudflare R2 or Backblaze B2.
2. **A real-room test** when a few friends are free: real cameras and microphones, a capture card, a clap for audio sync, and one person on a restrictive network to see whether TURN over TLS (D11) is needed.
3. Carry D16 and the 3-second start delay into the phase 3 room page and assembler design.

## How to rerun

Not as written any more. The spike's token and webhook endpoints lived in a throwaway API that phase 2 replaced with the real server (`docs/DECISIONS.md`, D24), and `infra/scripts/spike-env.sh` went with it. The page and the two scripts are still in `apps/web/spike/`; they need a token endpoint again, which phase 3 adds to the real API, before they can run.
