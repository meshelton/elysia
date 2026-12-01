# Spike: clip rendering in a DigitalOcean MicroVM (D22)

2026-12-01. Status: **works, go**, with three conditions that the measurements forced: an idle timeout of at least one minute, an answer that streams, and a filler file that keeps memory warm. Everything created for the proof was destroyed at the end.

## Recommendation

- **Go.** A paused MicroVM took a render request, read four originals from Spaces in NYC3 with Range requests, encoded a 30-second 1080p60 clip, uploaded it with a presigned PUT and answered, in 32 seconds on 4 vCPUs. One clip costs about half a cent.
- **Size: 4 vCPUs (8 GiB).** 27 seconds a clip against 21 to 24 on 8 vCPUs and 41 to 49 on 2. The 8-vCPU size resumes more slowly (9 to 14 seconds against 6 to 9) and costs twice as much for 5 seconds saved.
- **Image: DigitalOcean's container registry**, Starter tier ($0), in MKC1. The image is private and the MicroVM needs no pull credentials.
- **Idle timeout: 1 minute.** Shorter ones pause the MicroVM in the middle of a render (see "Pausing"). Longer ones only add cost.
- **The caller asks for a streamed answer** (`Accept: application/x-ndjson`). A silent request is cut off by the gateway after 125 seconds.
- **`RENDER_WARM_MB=1500`** on the 4-vCPU size. It takes 5 to 10 seconds off every clip (see "Cold memory").

## What was built

- `apps/renderer`: the HTTP server for the MicroVM, its Dockerfile and tests that run it with real ffmpeg. Node's standard library only, no dependencies.
- `infra/src/digitalocean/MicroVm.ts`: a custom Alchemy resource, with lifecycle tests against the fake API.
- `infra/scripts/microvm-proof.mjs`, `microvm-presign.mjs`, `microvm-sdk-check.ts`: the measurement tools.

## The test clip

A 30-second clip cut from 5 seconds into four originals in a Spaces bucket in NYC3, each read through a presigned link:

| Input | Format |
| --- | --- |
| Game | VP8 in WebM, 1920x1080 at 60 frames a second, 8 Mbit/s, 46 MB |
| Camera | H.264 in MP4, 1280x720 at 30, 14.5 MB, laid over the game at 22% width |
| Game audio, microphone | Stereo Opus in OGG, mixed |

Output: H.264 (`libx264`, `veryfast`, CRF 20) and AAC in MP4, 1920x1080 at 60, about 50 MB. The pictures are test patterns with noise added, which is hard to compress (13 Mbit/s at CRF 20). ffmpeg is Debian 12's 5.1.

## Measurements

### Render time, 30-second clip

Seconds from the request arriving to ffmpeg finishing, on a running MicroVM. Upload adds 0.8 to 2.5 seconds.

| vCPUs | No filler | With filler | Generated source, no filler | Generated source, with filler | `medium` preset, no filler |
| --- | --- | --- | --- | --- | --- |
| 2 | 40.3, 44.3, 44.9, 46.6 | 41.0, 42.0, 48.7 (1 GB) | 19.2 | 14.2 | 81.3 |
| 4 | 31.9, 33.8, 35.4, 36.2, 39.2 | 26.5, 26.9, 27.2 (1.5 GB) | 16.2 | 8.1 | 57.8 |
| 8 | 29.9, 30.4, 31.9, 32.4 | 20.5, 22.0, 24.1 (3 GB) | 15.1, 16.0 | 12.2 | 44.0 (33.3 with filler) |

"Generated source" is ffmpeg's `lavfi` test picture with one overlay and a tone: no network and no decoding.

From a paused MicroVM, request to answer, with filler: **32.0 seconds on 4 vCPUs**, 44.1 on 2.

For comparison, the same command in the same image on the development machine (i9-10850K, local files): 35.0, 18.7 and 11.3 seconds on 2, 4 and 8 cores. The app server was not measured: no Droplet exists and the proof was not allowed to create one.

### Where the time goes

On 8 vCPUs without the filler, nothing is encoded for the first 21 seconds, then all 30 seconds of video are encoded in 10. Two fixed costs, not the encoder, decide the total:

1. **Cold memory, about 10 seconds.** See below.
2. **Opening the inputs over HTTPS, about 10 seconds.** Every seek is a new TLS connection from MKC1 to NYC3 at about 0.3 seconds each. WebM and MP4 take 4 requests (1.3 seconds each file). An OGG seek is a search and takes 13 or 14 requests (3.6 and 3.9 seconds). ffmpeg opens inputs one after another. `-multiple_requests 1` did not help.

### Cold memory

A MicroVM is given memory as it is first touched and takes back what the guest frees within seconds. A new ffmpeg process touching about 450 MB therefore spends about 10 seconds in the kernel, every time:

| 10 seconds of 1080p60, `veryfast`, 8 vCPUs | Wall time | Kernel time |
| --- | --- | --- |
| Run 5 or 25 seconds after the last one | 11.2 to 13.0 s | 13.4 to 15.3 s |
| Run straight after another | 2.2 s | 1.4 s |
| Run 20 to 30 seconds later, with free memory held in the page cache | 3.0 and 4.1 s | 1.8 and 2.7 s |

Memory taken from the page cache does not pay the cost. So the renderer can write a filler file once and read it again after each render (`RENDER_WARM_MB`, off by default). Glibc's huge-page setting made no difference. The filler is a workaround for a preview product's behaviour and should be re-measured when MicroVMs leave preview.

### Creation and resume

| | Seconds |
| --- | --- |
| Create from the registry image (259 MB compressed), to `running` | 12.6 to 15.9 (10 samples, all sizes) |
| Same, to the first answer from the server | 13.2 to 17.3 |
| Create from public `nginx`, to `running` | 7.9, 8.5, 8.7 |
| Resume, 1 vCPU, `nginx` | 0.8, 2.0, 3.1 |
| Resume, 1 vCPU, renderer | 1.9, 2.7, 3.7 |
| Resume, 2 vCPUs, renderer | 4.0, 4.1, 5.3 (3.6, 3.9 with filler) |
| Resume, 4 vCPUs, renderer | 5.8, 6.0, 6.9 (7.2, 7.7, 9.1 with filler) |
| Resume, 8 vCPUs, renderer | 8.8, 9.1, 13.6 |
| A request to a running MicroVM | 0.17 to 0.3 |
| Pause after the last request, 1-minute timeout | 65 to 102 after the request |

Resume is the time for a `GET /health` sent to a paused MicroVM to answer. For a moment after `running`, the endpoint can answer 404.

### Reading and writing over HTTPS

| Check | Result |
| --- | --- |
| Range request from inside the MicroVM | 206 with the right `Content-Range` |
| ffmpeg seeking 30 seconds into the 46 MB WebM | 4 requests with `Range` headers, 2.4 MB read |
| Download, NYC3 to MKC1, 46 MB | 29, 44 and 66 MB/s |
| Upload with one presigned PUT, 50 MB | 0.8 to 2.5 s, 20 to 60 MB/s. A 136 MB file took 5.6 s |
| The uploaded file | Downloaded and checked: H.264 1920x1080 at 60, stereo AAC, 30.0 s, the size the renderer reported |

The PUT carries a `Content-Length`. A presigned link refuses a chunked body.

### Authentication

Every request to the endpoint needs `Authorization: Bearer <token>`, checked before it reaches the container. A MicroVM access token is limited to one MicroVM:

| Request with the access token of MicroVM A | Status |
| --- | --- |
| A's endpoint | 200 |
| Another MicroVM's endpoint | 403 |
| The DigitalOcean API (list MicroVMs, run a command in A) | 403 |
| No token, a wrong token, the token in the query string | 401 |

Tokens can expire or not, up to 10 a MicroVM, revoked at once and with the MicroVM. A team API token with `microvm:access` reaches every MicroVM regardless. The `MicroVm` resource makes one access token and keeps it in the stack's state.

### Pausing during a render

| Idle timeout | Request | Outcome |
| --- | --- | --- |
| 1 minute | 420 s, streamed, MicroVM running | Completed. Never paused |
| 1 minute | 150 s, streamed, 1 and 2 vCPUs | Completed |
| 1 minute | 90 s, streamed, the request woke it | Completed |
| 1 minute | 150 s, silent | MicroVM stayed awake, but the gateway answered 524 at 125 s and the render was dropped |
| 30 seconds | 90 s, streamed, the request woke it | **Paused at 48 s.** The caller's stream failed at 170 s |
| 30 seconds | 90 s, streamed, MicroVM running | **Paused at 44 s** |
| 10 seconds | Real clip, the request woke it | **Paused at 14 s** |
| 1 second | `GET /health` | Resumed and paused again within 3 seconds, repeatedly. No answer in 60 s |

With a 1-minute timeout an open request keeps the MicroVM awake well past the timeout. With shorter timeouts it does not. The documentation says only that requests and outbound traffic count as activity; why short timeouts behave differently was not found. Timeouts between 30 and 60 seconds, and renders longer than 7 minutes, were not tested.

### Cost of one clip

Compute is $0.022 a vCPU-hour and $0.0085 a GiB-hour, billed by the second while running. Resuming and paused time are free. The MicroVM stays up about 80 seconds after the request before it pauses.

| vCPUs | Per hour | Render and upload | Running, with idle tail | One clip | One clip at the 5-minute default timeout |
| --- | --- | --- | --- | --- | --- |
| 2 | $0.078 | 44 s | 124 s | $0.0027 | $0.0079 |
| 4 | $0.156 | 28 s | 108 s | $0.0047 | $0.015 |
| 8 | $0.312 | 23 s | 103 s | $0.0089 | $0.030 |

Add $0.0005 for sending 50 MB out ($0.01 a GiB). The last column is calculated, not measured. Clips made within a minute of each other share one idle tail.

Standing costs: disk at $0.05 a GiB-month for what is used (1.3 GB for the image, plus the filler: about $0.14 a month on 4 vCPUs), and the registry (Starter $0; Basic $5 a month). A hundred clips a month on 4 vCPUs is about $0.65 in all.

## Getting an image in

| Path | Result | Cost |
| --- | --- | --- |
| Container registry | **Used for every measurement.** Private. The MicroVM pulled with only the image reference. The registry can live in MKC1 | Starter: $0 for one repository and 500 MiB. The image is 259 MB, and a second tag added nothing. Basic: $5 a month for 5 repositories and 5 GiB |
| Public image | Works (`nginx` from Docker Hub). Not tried with the renderer: it would mean publishing it at a third-party registry | Free on Docker Hub or GHCR. The image would be public |
| Checkpoint of a running MicroVM | Not tested: the proof was not allowed to create one. Documented: storage at $0.05 a GiB-month, the size cannot change, and a checkpoint cannot be restored once its origin MicroVM is destroyed if that had environment variables | |
| Files uploaded into a stock image | Not sensible: 64 MiB a file, commands limited to 40 seconds, and a container whose main process exits fails the MicroVM | |

## Traps

- **The update call does not work.** `PATCH /v2/microvms/<id>` is documented for the name, tags and idle timeout. It answered 405 from `curl`, `doctl` and the SDK. Nothing can be changed in place today.
- **Idle timeouts under a minute break renders,** and 1 second makes a MicroVM unreachable. The API accepts both.
- **The gateway cuts a silent request at 125 seconds** (Cloudflare 524). The renderer then sees the caller gone and stops the render.
- **Cold memory** and **slow input opening**, above. The second belongs to the real clipper: fewer, larger seeks or locally cached audio would help. Not tested.
- **The MicroVM operations are in the SDK's main module** in the pinned 1.0.0-rc.21 (`DigitalOcean.createMicrovm`), not under `unstable/digitalocean`. Its update has no idle-timeout field. Every other call was checked against the live API and decodes.
- **The API's reported state lags.** A MicroVM can still read `paused` a moment after it has answered a request.
- **Deleting is idempotent and quick:** `terminating` for a second, then 404. A second delete answers 204.
- **Names are unique in a region** (409), and only 2 GiB a vCPU is accepted (400).
- **Account limits:** 50 MicroVMs, a 2-hour maximum idle timeout, and a stated memory limit of 16 GiB. 18 GiB of MicroVMs existed at once without refusal, so where that limit bites was not found.
- **Tags are left behind.** Tagging a MicroVM creates an account tag that outlives it. The `MicroVm` resource does not remove it yet.
- **Environment variables are fixed at creation** and never returned, so changing one replaces the MicroVM, with a new address and token.

## The `MicroVm` resource

Create, find again by name within the stack's own tag, wait until it serves, make one access token, delete and wait until gone. A rename goes through the SDK's update; every other change replaces the MicroVM, old one first. A failed MicroVM is deleted and recreated on the next deploy. Since the live API refuses updates, a rename fails the deploy today, and a test covers that. It was not run through `alchemy deploy`, which the proof was not allowed to do; its API calls were run against the live API by `microvm-sdk-check.ts`.

## Not verified

- Render time on the app server, for comparison.
- A real recording from LiveKit Egress as input. The originals here were made with ffmpeg, and hours-long files may seek differently.
- The real ffmpeg arguments. The proof used a simple command of its own behind `render(request)`.
- Checkpoints, restricted outbound traffic, VPC networking.
- Two renders at once on one MicroVM.
- A render from paused on 8 vCPUs with the filler, and filler sizes other than those in the table.
- The `MicroVm` resource in a real deploy, and the registry image built and pushed by the stack.
- What the account was billed. The figures above come from the published rates.
