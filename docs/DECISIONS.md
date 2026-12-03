# Decisions

Every divergence from `docs/DESIGN.md` or `CLAUDE.md`, and every choice they left open, with the reason. Newest last.

## D1. Repo layout (phase 1, scaffold)

The layout suggested in `CLAUDE.md` is used as written, with these details:

- `infra/` is a workspace package and holds the stack at `infra/alchemy.run.ts`. Alchemy's monorepo guide puts `alchemy.run.ts` at the workspace root; we keep it in `infra/` and run `alchemy` from there. Alchemy resolves relative paths from the working directory, so every path in the stack must be anchored with `import.meta.url` or `import.meta.dirname`.
- `crates/vision/`, `companion/` and `packages/modules/*` are not created yet. They arrive with their phases (6, 4 and 6). The workspace globs already include `packages/modules/*`.
- `DESIGN.md` moved from the repo root to `docs/DESIGN.md`, where `CLAUDE.md` and `KICKOFF.md` expect it.

## D2. Package manager and pinning

- **pnpm 10.33.2 on Node** (26 locally; Alchemy needs 24.11.1 or newer). Bun is not used. `@effect/platform-bun` is installed only because `@alchemy.run/docker` requires it as a peer.
- Shared versions are pinned once, in the `catalog:` block of `pnpm-workspace.yaml`. Packages reference them as `catalog:`.
- `pnpm check:pins` (`scripts/check-pins.mjs`) fails on any version range in the catalog or in a `package.json`.

## D3. Pinned versions (checked 2026-11-30)

| Package | Version | Note |
| --- | --- | --- |
| `effect`, `@effect/platform-node`, `@effect/platform-bun`, `@effect/sql-pg`, `@effect/vitest` | 4.1.7 | Stable v4, not a release candidate |
| `alchemy`, `@alchemy.run/docker`, `@alchemy.run/effect-cluster` | 2.0.0-beta.87 | Requires `effect ^4.1.4`. The three must always share one version |
| `@distilled.cloud/digitalocean` | 1.0.0-rc.21 | Requires `effect ~4.1.7`, so Effect cannot move past 4.1.x without a new SDK release |
| `typescript` | 7.0.2 | |
| `vitest` | 5.1.2 | Required range of `@effect/vitest` 4.1.7 |

The lockfile resolves a single copy of `effect`.

## D4. Effect cluster and workflow modules are no longer under `effect/unstable/*` (divergence from CLAUDE.md)

`CLAUDE.md` and `DESIGN.md` say the cluster, workflow and eventlog modules live under `effect/unstable/*`. In Effect 4.1.7 they are stable subpaths: `effect/cluster/*`, `effect/workflow/*`, `effect/eventlog/*`, `effect/http-api/*`, `effect/rpc/*`, `effect/sql/*`. There is no `effect/unstable` export.

Likewise `@effect/cluster` and `@effect/workflow` on npm are the old v3 packages and are not used.

Effect on the design: none, other than import paths. The risk row "Effect v4 cluster, workflow and RPC modules are still under `effect/unstable`" is now smaller than written. `CLAUDE.md` should be updated to match.

## D5. Alchemy's cluster provider is `@alchemy.run/effect-cluster`

`DESIGN.md` refers to `ClusterDocker` and `SwarmPool` without naming a package. They come from `@alchemy.run/effect-cluster/Docker`, used together with `@alchemy.run/docker`.

## D6. The media server is ephemeral (divergence from DESIGN.md, decided by the user 2026-11-30)

DESIGN.md has two always-on Droplets. The media server now exists only while it is needed.

- `SC_MEDIA=off` on a deploy removes the media Droplet, its firewall, its DNS record, the LiveKit containers and its swarm node. The app server, Postgres and the app pool keep running. Measured: 43 seconds.
- A normal deploy brings it back. Measured: about 3 minutes until LiveKit and the vision pool are running.
- The vision pool stays declared while the media server is off, with zero runners. Work sent to it waits in Postgres and runs when the server returns (verified in the infrastructure spike).
- LiveKit's API key and secret are kept across off and on, because the API signs room tokens with them.

Why: DigitalOcean bills a Droplet for as long as it exists, and the media server is used a few nights a month. Open consequences are listed in `docs/spikes/infrastructure.md`: certificates, the changing address, and where clip renders run when the server is off.

## D7. Three firewall rules beyond DESIGN.md's list

DESIGN.md "Firewall and ports" is implemented as written, plus:

- **22/TCP on both servers.** Alchemy runs Docker on each server over SSH. Key-only login. `SC_SSH_FROM` narrows it to given addresses; it defaults to anywhere.
- **All TCP and UDP from the VPC's own range.** This is the private network DESIGN.md already assumes for Postgres, cluster and swarm traffic.
- **7885/UDP on the media server.** LiveKit Ingress needs it for WHIP media (the OBS path in phase 4). LiveKit's docs list it; DESIGN.md does not.

## D8. Media server size: NYC3 has no CPU-Optimized Droplets on this account (divergence, needs a decision)

DESIGN.md calls for a CPU-Optimized Droplet in NYC3. The account's size list offers no dedicated-CPU size there: `c-*` sizes are only in SFO2, and the `-intel` variants only in NYC2 and SFO3.

The spike uses `s-4vcpu-8gb-amd` (shared CPU, $56 a month, $0.083 an hour). Options for the real thing:

1. Stay in NYC3 on shared CPU (`s-8vcpu-16gb`, $0.14 an hour). Simple, but another tenant can take CPU during a night.
2. Move both Droplets to NYC2 for `c-8-intel` ($0.32 an hour). The bucket stays in NYC3, and the VPC moves with the Droplets.

To be decided after the recording spike measures CPU use.

## D9. Cluster on Docker: both open questions answered "no", with a small fallback

**Does `ClusterDocker` deploy through a remote SSH context?** Partly. `ClusterDocker.Database` takes a `context`. `ClusterDocker.SwarmPool` does not: it deploys to the Docker CLI's current context.

**Can a `SwarmPool` be pinned to a node?** No. It has no placement option. It also builds its image on the manager without pushing it, so no other node could run it, and `ClusterDocker.Database` has no placement either, so Postgres could be scheduled away from its volume.

DESIGN.md's fallbacks (one swarm per Droplet, or plain container runners) were not needed. Instead `infra/src/cluster/Pools.ts` rebuilds the database and the pool, about 100 lines, on the provider's own pool builder with three additions: a Docker context, a placement constraint, and an image pushed to a registry. The result is the design as drawn: one two-node swarm, one cluster, each pool on its server.

What this costs:

- The pool builder is internal to `@alchemy.run/effect-cluster` and its `package.json` blocks the import, so it is imported by file path. It is tied to the pinned version, and an upgrade needs this file re-checked. Worth asking upstream for `context` and `placement` on `SwarmPool`.
- **A private registry** runs as a swarm service on the app server, published on the swarm's routing mesh, so every node reaches it at `127.0.0.1:5000`. It is not in either firewall.
- **Joining the swarm** is a custom resource (`Host.SwarmWorker`), since Alchemy has none. Destroying it removes the node from the manager.

## D10. LiveKit containers use host networking (divergence)

DESIGN.md says single-port mode means "a normal container port mapping works". LiveKit server, Egress, Ingress, Redis and the media Caddy run with host networking instead: LiveKit Ingress requires it for WHIP, and it is what LiveKit's own deployment uses. Redis binds to localhost only, and the cloud firewall keeps LiveKit's API port (7880) private.

One side effect: Caddy's HTTP/3 would take 443/UDP, which is LiveKit's TURN port, so HTTP/3 is off on the media server.

## D11. TURN over TLS is not set up (divergence, open)

DESIGN.md puts signalling, WHIP and TURN over TLS on one hostname and says no SNI routing is needed. That does not hold: TURN over TLS is not HTTP, so Caddy cannot share 443/TCP between it and signalling without a layer-4 build and a second hostname, which is how LiveKit's own generator does it.

Today the media server offers UDP on 7882, TURN over UDP on 443, and ICE over TCP on 7881. A friend on a network that only allows 443/TCP could not connect. Adding it means a `turn.` hostname and a Caddy image with the layer-4 module.

## D12. Where cluster code lives

- Entity and workflow declarations and their logic are in `apps/server/src/cluster/`. Declarations use Alchemy's `Cluster.Entity` and `Cluster.Workflow` classes, so `apps/server` depends on `@alchemy.run/effect-cluster`.
- The files that bind an implementation to a pool are in `infra/src/cluster/` (`ProbeLive.ts`, `CrossPoolCheckLive.ts`), because the pool is an infrastructure Layer. Alchemy generates each pool's entry point, so there are no hand-written app and vision entry points.
- The spike API is an Alchemy `Docker.Service` whose program Alchemy bundles and runs on Bun. Whether the real API stays on Bun or moves to a Node image is a phase 2 decision (BetterAuth and `@effect/sql-pg` need checking on Bun).

## D13. Spike shortcuts to revisit before real use

- **Alchemy state is local** (`infra/.alchemy/`, not committed). DESIGN.md wants it remote.
- **Deploys log in as root** with the deployer's own SSH key. Alchemy's docs recommend a dedicated `deploy` user.
- **Host keys are trusted on first use**, read with `ssh-keyscan` right after a server is created and written to `~/.ssh/known_hosts`.
- **The existing SSH key is reused.** DigitalOcean rejects a second copy of a public key, so the `SshKey` resource uses the one already in the account and never deletes or renames it.

## D14. Raw recording paths carry the source and the track id

DESIGN.md's layout is `raw/<room>/<participant>/<track>-<start>.<ext>`. Files are written as `raw/<room>/<participant>/<source>-<track id>-<start>.<ext>`, for example `raw/night/sam/camera-TR_VCwokTGobTggKf-2026-12-01T033630.mp4`. The source (`camera`, `microphone`, `screen_share`) makes a listing readable, and the track id keeps a reconnect's new file apart from the old one.

Egress also writes a small manifest (`EG_<id>.json`) next to each file with the egress's start and end times. The assembler can ignore them or use them as a second source for start times.

## D15. Egress settings beyond the defaults

- **`track_cpu_cost: 0.2`.** Egress admits a request only if it has that many cores free, and the default for a track is a whole core. With the default, a room where nine tracks started together had three of them wait 16 seconds before recording began. Measured, a track egress averages 0.02 to 0.08 of a core and peaks at 0.2.
- **`file_output_max_duration: 8h`**, as DESIGN.md asks (above the longest night).

## D16. Cameras must publish at a fixed resolution (new requirement for phase 3)

Track egress copies video as sent. A browser normally starts a camera small and grows the picture as it learns the bandwidth, and the recording changes size with it: one test file went 320x180, 480x270, 640x360, 960x540, 1280x720 over 15 seconds, and ffmpeg reported decode errors in it. MP4 does not carry a change of size cleanly.

Publishing with `degradationPreference: "maintain-resolution"` fixes it: the recording is one size from the first frame, with no decode errors, and the browser lowers frame rate instead when bandwidth is short. The room page in phase 3 must publish every recorded H.264 track this way. OBS over WHIP already sends a fixed size.

## D17. The recordings bucket

- The stack creates `sc2-<stage>-recordings-<random>` in NYC3. Bucket names are shared across the region, hence the suffix.
- Two Spaces keys: one with access to all buckets, which DigitalOcean requires to create a bucket and which is used for nothing else, and one limited to this bucket, which Egress uses.
- **Spike only:** destroying the stack empties and deletes the bucket (`emptyOnDestroy`), so that `alchemy destroy` leaves nothing behind. This must be turned off before real nights are recorded.

## D18. Spike shortcuts in the recording path

- **No accounts yet.** `/token` and `/webhooks` require a random key in an `x-spike-key` header, generated by the stack. BetterAuth replaces it in phase 2.
- **Webhook idempotency keys are held in memory** in the API process. From phase 2 the Session entity holds them.
- **The test page is plain TypeScript**, not React. It is a throwaway for driving the spike.

## D19. The backup spike is deferred (decided by the user 2026-11-30)

Phase 1's fourth spike (WAL-G from Postgres to a second provider's bucket, plus one full restore drill) was not done. DESIGN.md's "Done when" for phase 1 lists it, so phase 1 closes with this item open.

Nothing is at risk yet: there is no real data until phase 2. The event log is the source of truth from then on, and it lives on one Droplet's disk, so the backup and a restore drill need to be in place before the group starts using the new site.

## D20. Sign-in starts with email and password (decided by the user 2026-11-30)

DESIGN.md makes Discord OAuth the main way in, with email magic links as a fallback. Phase 2 starts with BetterAuth's email and password instead, because it can be built and tested without a Discord application or any outside service. Invites and roles are built as designed. Discord sign-in is added to the same BetterAuth setup afterwards; the "Done when" for phase 2 (the group logs in with Discord) stays as written.

## D21. No upload path in phase 2 (decided by the user 2026-11-30)

The current site gets its sessions from `upload.py`. 2.0 does not port it: nobody will use it once the server records sessions itself in phase 3. Phase 2 is built and tested against generated test sessions (synthetic video and audio made with ffmpeg, written through the same Session events phase 3 will write).

Consequence: phase 2's "Done when" (the group uses the clip site as today, on the new stack) cannot be met with real nights until phase 3 exists. Phase 2 is done when the site works end to end on test sessions.

## D22. Clips render in a DigitalOcean MicroVM that scales to zero (decided by the user 2026-11-30)

DESIGN.md renders clips on the vision pool, on the media server. That server is now off most of the time (D6), so manual clips need somewhere else to render.

Clip rendering goes to a DigitalOcean MicroVM: a container with ffmpeg and the clipper behind a small HTTP endpoint. It pauses itself when idle and resumes on the next request, and compute is billed per second only while it runs. The API sends it one authenticated request with short-lived links to the originals and an upload link for the result. The application never creates or destroys infrastructure.

- An in-process renderer on the app server exists as well. Tests and local development use it, and it is the fallback.
- Both sit behind the `ClipRendering` interface, so which one runs is a deployment choice.

Known limits: MicroVMs are a public preview, exist only in the MKC1 region (originals are read from Spaces in NYC3 over the internet), and have no UDP or public address, so they can never host LiveKit. Resume time and ffmpeg speed there are unmeasured until the proof in `docs/spikes/microvm-renderer.md`.

Options considered and set aside: starting the media server on demand from the app (the app would hold cloud credentials and create servers), rendering only on the app server (slow, competes with the site), queueing until the next game night, and Cloudflare Containers (a second provider).

**Measured 2026-12-01** (`docs/spikes/microvm-renderer.md`): it works. From paused, a 30-second 1080p60 clip with four inputs read from Spaces in NYC3 was encoded, uploaded and answered in 32 seconds on 4 vCPUs, for about half a cent; a hundred clips a month is about $0.65. Three conditions came out of the proof:

- an idle timeout of at least one minute (at 30 seconds the MicroVM paused in the middle of a render);
- the answer must stream, because the gateway cuts a silent request at 125 seconds;
- the renderer keeps about 1.5 GB of memory warm (`RENDER_WARM_MB`), which saves roughly 10 seconds a render.

The image comes from a DigitalOcean container registry (Starter tier, free). The API has a trap: the documented update call answers 405, so a MicroVM cannot be changed in place, only replaced.

**Wired in since D33.** The site sends clips to the renderer when one is configured, and the stack declares the registry and the MicroVM. Until the stack is deployed with them, the site still renders clips in the API process (5.8 seconds for a short clip on the 2-vCPU app server).

## D23. The API writes to the event log directly; cluster entities for commands are deferred (divergence, to confirm)

DESIGN.md has a cluster entity own each session, clip and player stream, handling one command at a time. In phase 2 the API server calls the command logic directly on the event store instead (`apps/server/src/domain/Direct.ts`).

This is correct without entities: every append checks the stream's version, and a command that loses a race reloads and decides again (tested with concurrent commands on one stream). What entities would add is doing that without the retries, and a home for the long-lived state that phase 3's live Session needs.

Why deferred: an entity-backed API has to run inside Alchemy's own service runtime (Bun) to get entity clients, and BetterAuth, the Postgres client and ffmpeg are all unproven there. The logic is the same plain functions either way (`decide` and `evolve`), so moving a stream behind an entity later changes the wiring, not the rules. The natural point is phase 3, with the Session entity.

The cluster itself stays deployed: both pools, with the trivial entity and workflow from the infrastructure spike.

**Since D39** durable work (clip rendering, session assembly) runs as workflows on an engine the API process hosts itself. The reason above holds for Alchemy's cluster wrapper, not for Effect's cluster. Commands still go to the event log directly.

## D24. The recording spike's API is gone from the stack

The spike API (`/token`, `/webhooks/livekit`, `/cross-pool`) was a throwaway. The stack now deploys the real server and site in its place:

- **API:** the server as a Docker image (Node, ffmpeg, the server package), run as a swarm service on the app server.
- **Site:** the web app built to static files in a Caddy image; Caddy serves them, passes `/api` to the API and terminates HTTPS.
- **Database:** the event log, read models and accounts share the cluster's Postgres database for now.
- **Media:** the bucket the recording spike created is the site's media bucket.

LiveKit is deployed when the media server is on. From phase 3 it posts webhooks to `/api/webhooks/livekit` on the real server (D26).

## D25. Fixes from the phase 2 code review (decided alone, 2026-12-01)

Three independent reviewers read the phase 2 code. None found an access bypass or an injection. The fixes that changed behaviour someone could rely on:

- **A failed clip's reason is ours, not the underlying error's.** Members and public share links see a short fixed phrase ("the video could not be encoded"); ffmpeg's and the store's own words stay in the server log, with signatures removed from links.
- **The public clip endpoint returns less.** `PublicClip` has the id, title, status and the two links. Who made the clip, its session and its failure reason are for members.
- **A render has a time limit**: thirty times the clip's length, and never under five minutes. A stalled network read ends after 30 seconds.
- **Clips left "rendering" by a crash are rendered again at start-up.**
- **Deletes remove files before records**, so a delete that fails half way can be asked for again and finishes.
- **A projection whose code throws stops alone and reports it**; one that keeps failing stops after 30 tries. Before, either froze every read model silently.
- **A user's player id is derived from the user id**, so retrying registration cannot make a second player.
- **An invite claimed by a sign-up that never finished is free again after 10 minutes.**

Left open from the review, for a later pass: a merged player is not followed by `getPlayerByUser`; two players can be merged into each other; `getSession` reads its parts in separate statements. (Two admins demoting each other at once is fixed: a role change that would leave no admin is refused.)

## D26. How a live night becomes a session (decided alone, 2026-12-01; to confirm)

DESIGN.md describes the pipeline but leaves these open. All were chosen for phase 3 while the user was away, and are cheap to change.

- **The room's name is the session's id.** Raw recordings therefore sit under `raw/<session id>/`.
- **A session starts on the first published track, not the first join.** An empty room leaves nothing behind. LiveKit is the record of a room nobody has published in yet.
- **Time zero is `SessionStarted.startedAt`.** A track's `offset` is where its first frame sits, in seconds after that. A camera that joined an hour in has an offset of 3600.
- **A night ends when an admin presses "Stop for the night"**, or when LiveKit closes the empty room. Assembly starts once the room's recordings have all finished.
- **A night with no recordings is deleted**, not kept as an empty session.
- **Assembly runs in the API process**, one session at a time, and resumes at start-up. DESIGN.md makes it a cluster workflow on the vision pool; that waits on the same thing as D23. The logic is plain functions either way.
- **One recording, one track.** A person who reconnects appears as two tracks. DESIGN.md's joining of pieces with gaps filled is not built yet.
- **Originals are the raw recordings.** Nothing is copied; only previews are encoded.
- **Guests cannot enter the live room yet.** Members and admins only.
- **The media server is started by hand** (`pnpm stack:up` in `infra/`) before a night and stopped after (`pnpm stack:media-off`). While it is off the live page says so.


## D27. Phase 3 as built, where it differs from the plan (decided alone, 2026-12-01)

- **The viewer's clock no longer needs a game video to lead it.** The game video still leads wherever it has a picture. Elsewhere (before a late game feed starts, or in a session with cameras only) the clock keeps time on a timer and hands over when the game's range begins. Live recordings made this necessary: nothing is recorded in a night's first second, and a camera-only night is valid.
- **A sweep finishes nights the webhooks missed.** (Removed in D39: the assembly workflow waits and looks by the same rules.) Once a minute, every ended and unassembled session is looked at: assembled if it has recordings and nothing is still recording, deleted on the second look if it has none, and left alone with an error in the log if the bucket holds recordings the log never heard of.
- **A feed owner's name comes from the user's player.** LiveKit's `track_published` webhook carries the identity but an empty name (seen on a real server).
- **The live page does not use LiveKit's React components.** It talks to `livekit-client` through a small interface of its own, so the page can be tested without WebRTC. `@livekit/components-react` and `-styles` are pinned but unused; remove them if that stays true.
- **The webhook route answers 500 when our own storage fails**, so LiveKit delivers the event again. A bad signature is 401; everything else is 200.
- **Rooms close by themselves:** 10 minutes after creation if nobody joins, 5 minutes after the last person leaves. That ends a night nobody stopped by hand.
- **Local development has a real LiveKit.** `scripts/dev-services.sh live` starts LiveKit, Egress and Redis in Docker, recording to the local bucket. `apps/web/e2e/live.mjs` runs a whole night against it in Chromium with fake devices.

Known gaps, none of them hidden:

- A recording that finishes after assembly has read the session is not in the session. The 5-second settling wait and the sweep make this unlikely, not impossible.
- Sync between tracks trusts LiveKit's recorded start times. It has not been measured on real cameras and a real capture card.
- A capture card's sound is not published; only its picture.
- The match in progress is found by polling the session, because `LiveStatus` does not carry it.

## D28. Phase 5 as built (decided alone, 2026-12-01)

- **Suggestions are computed, not stored.** `highlightSuggestions` in the core turns a session's markers into clip suggestions (8 seconds before to 3 after), in the browser. A suggestion counts as made when a clip with the same range exists. A game module's highlights go through the same function once a module exists; none does yet.
- **Multi-feed layouts reuse the clip layout that already existed.** A clip's boxes may now be game feeds as well as cameras, and there may be eight instead of five. Side by side is two to four game feeds as boxes with no main picture; picture in picture is a main picture with the other feeds small in a corner. No new event version was needed.
- **Not built:** each player's webcam placed on their own view (a track view does not say whose it is), a module's own layouts such as a "kill cam" (the hook is in the module interface, unused), and sound in the side-by-side preview on the page (the clip itself has sound).

## D29. "Go live with OBS": the server and the room page (decided alone, 2026-12-01; to confirm)

The desktop companion itself is in `companion/`. This is everything else: the link, the endpoints the companion calls, the ingress, the recording and the room page. The contract between the two is `packages/core/src/companion.ts` and was not changed.

**How it works.** The room page asks `POST /api/live/obs-feeds` for a link and opens it. The companion trades the link's code in at `POST /api/companion/feeds` and gets a WHIP address, a stream key and a feed token. OBS streams to the address; LiveKit publishes the stream in the night's room as a participant of its own, and Egress records its tracks like anyone else's. The companion asks `GET /api/companion/feed` whether the night is still on, and calls `DELETE /api/companion/feed` when the person stops the feed.

**What a real LiveKit does with a WHIP stream** (LiveKit 1.13.11, Ingress 1.6.0, checked locally with ffmpeg's WHIP output):

- Without transcoding, Ingress does not handle the media at all. It passes the WHIP request on to LiveKit's own WHIP endpoint, so the media arrives on LiveKit's ordinary ports (7882/UDP, 7881/TCP). Ingress's own media port (7885/UDP, D7) is only used when transcoding, which we do not do. The firewall rule can stay.
- **The tracks arrive as a camera named `synthesized-camera` and a microphone named `synthesized-microphone`.** The track names and sources an ingress can be created with (`video.name`, `video.source`, and the same for audio) are ignored on this path: asking for `game:Factorio` as a screen share changed nothing. The participant's identity and name are honoured. The `track_published` webhook carries the identity and no name, as for people (D27).
- Deleting an ingress takes its participant out of the room at once.
- LiveKit answers a WHIP request only after it has gathered all its network candidates. With `use_external_ip: false` and no `node_ip` it asks public STUN servers from every network interface, and one that cannot reach them (a Docker bridge, a VPN) holds each attempt back for seconds. On the development machine the answer took 13 seconds, past the ten Ingress allows for writing it, and the client got none. The local LiveKit therefore runs with `node_ip: 127.0.0.1` and `enable_loopback_candidate`, which also suits a browser on the same machine. Production uses `use_external_ip: true`, for which LiveKit's source adds no STUN servers, so the wait should not happen there. **That has not been tried on the real media server.**

**Choices**

- **The label travels in the feed's identity.** Since LiveKit ignores track names here, the identity is the only thing the server chooses that reaches both the webhooks and every browser. It is `feed:<user id>:<nonce>.<label in base64url>` (`obsFeedKey` in `packages/core/src/live.ts`); the contract's `ownerOfIdentity` still reads the owner. Nothing has to be looked up when a webhook arrives, and the room page needs no extra data. The raw recordings of a feed are filed under that identity, e.g. `raw/<session>/feed:<user id>:<key>/camera-TR_…mp4`.
- **A feed's tracks are told apart by picture or sound only** (`feedOfTrack`): the MIME type when there is one, else the source. Both are kind `game`; the picture is labelled with the feed's label and the sound "<label> audio", as a screen share's sound is "<name>'s screen audio". The owner is the person who started the feed, and the owner's name comes from their player, as for people.
- **Codes and feed tokens are stateless**: the claims and an HMAC-SHA256 over them with the server's auth secret (`apps/server/src/companion/codes.ts`). A code lasts five minutes and says whose feed it is, the owner's name, the label, the room and a nonce. A feed token says the ingress, the room and the user, and lasts a day. The two are signed differently, so one cannot pass as the other. DESIGN.md has the link carry "a one-time feed token"; here the link carries a one-time code that is traded for the feed token, so the token never appears in a link.
- **"Once" is remembered in memory.** Used nonces are kept by the API process until their code would have run out. After a restart a code could be traded in a second time within its five minutes; the result would be a second ingress for the same person. With more than one API process this needs a shared store.
- **Nothing is made on the media server until the code is traded in.** Asking for a link only finds or makes the night's room, exactly as joining does. The ingress is made by the claim, so a link nobody opens leaves nothing behind. The claim also re-creates the room (a no-op when it exists), so that a room that closed in the meantime comes back as one that records.
- **A code for a night that has since ended is refused with 401**, and a claim that fails because the media server is off (503) does not use the code up.
- **Feed status follows the session**: `live` while the session is being recorded; `ended` once it has ended or been assembled. Before anyone has published there is no session, and the room is the record: `live` if LiveKit has it, `ended` if not, 503 if LiveKit cannot be asked. It does not check that the ingress still exists.
- **`DELETE /api/companion/feed` answers 204 with no body**, also for a feed that is already gone. The contract names no body for it.
- **Ingresses are deleted when the night ends**: by "Stop for the night" before the room is closed, and on `room_finished` for a room that closed by itself. Left behind, an ingress would let OBS reconnect, and LiveKit would open a fresh room of the same name with no recording.
- **Bitrate and frame rate** are the contract's constants (8000 kbit/s, 60 fps). Nothing on the server enforces them; the stream is recorded as OBS sends it.
- **On the room page** a feed from OBS is a game feed of its owner: opt-in like the others, never a tile in the camera strip. The owner sees it listed as theirs with a note to stop it in the companion (the page cannot stop OBS), and can watch its picture but is not sent its sound, which is already playing on their computer.
- **The link is opened in a hidden frame**, not in the page's own window. LiveKit's client leaves the room when the page is about to be left, and a browser can treat a link to another program as that. The same frame is the target of the "Open the companion again" link shown afterwards.

**Not done or not checked**

- The browser really starting the companion from the link. A headless Chromium that is given a `smashclips://` link stops passing clicks to the page (it waits on a prompt nobody can see), so `apps/web/e2e/obs-feed.mjs` replaces `window.open` and checks which link the page opened and where. It has to be tried by hand with the companion installed, in Chrome and in Firefox.
- Real OBS. Everything was tried with ffmpeg's WHIP output (H.264 baseline without B-frames, stereo Opus), which is what OBS sends but is not OBS. ffmpeg's WHIP output refuses mono sound, so the test stream is stereo.
- The production path through Caddy (`/w`) and the public address. `infra/src/media/` already has Ingress, `ingress.whip_base_url` and the `/w` route, and was not changed.
- A member can make any number of feeds; there is no limit per person or per night.
- The page cannot stop a feed from OBS; only the companion can.

## D30. The capture companion as built (decided alone, 2026-12-01; to confirm)

The companion is in `companion/`: a Rust library with all the logic (`core/`), a command line over it (`companion-cli`), and a thin Tauri 2 window (`app/`). It is built with cargo and is not part of the pnpm workspace. It follows the contract in `packages/core/src/companion.ts` unchanged.

**Where it differs from DESIGN.md, on purpose**

- **OBS is not started with `--startstreaming`** (DESIGN.md step 3). OBS starts on the companion's profile with an empty scene, and the stream is started over the WebSocket (`StartStream`) once the person has picked a window. An empty scene is never sent.
- **The profile is written to disk; the capture is not.** The capture inputs are created over the WebSocket after OBS starts, from the input kinds that OBS reports, so no source JSON is hand-written per platform. The scene collection on disk holds one empty scene and no "Desktop Audio" or "Mic/Aux".
- **Window capture on every platform, not game capture.** Windows uses `window_capture` with Windows Graphics Capture. Game capture (hooking) is not offered; exclusive-fullscreen games may need it later.

**Choices DESIGN.md leaves open**

- **The companion's OBS things are all named "Smash Clips"** (profile, scene collection). The person's own profiles and scenes are never opened. If OBS is already open on the person's own scenes, the companion says "close OBS" and does nothing; it only reuses a running OBS that is already on its own profile.
- **When the feed ends the companion puts OBS back:** it selects the profile and scene collection the person had before, and asks OBS to close politely (SIGTERM, or `taskkill` without `/F`). Killing OBS would leave its "did not shut down properly" dialog for the next start.
- **OBS's WebSocket server is switched on in OBS's settings before OBS starts.** The `--websocket_port` and `--websocket_password` flags only override values; they do not enable the server. A port and password the person already set are kept. The settings are in `plugin_config/obs-websocket/config.json` from OBS 30.2, and in `global.ini` before.
- **Encoder: x264, CBR at the site's bitrate, a keyframe every second, no B-frames, `zerolatency`, Opus audio, 1920x1080.** One second because OBS's WHIP output does not answer keyframe requests, so a viewer who joins waits for the next keyframe. Hardware encoders are not chosen yet: the WebSocket API cannot list them, and their ids differ between OBS versions. x264 at 1080p60 costs CPU while a game runs; this is the first thing to revisit.
- **Sound is the game's only, or none.** Windows: a `wasapi_process_output_capture` input for the same window. macOS 13+: the window capture's own sound. Linux: none, because OBS 33 has no built-in per-application capture. Whole-system sound is never used.
- **On Linux OBS is started with `QT_QPA_PLATFORM=xcb`**, because OBS only lists windows (`xcomposite_input`) under X11. On a Wayland desktop this reaches games through XWayland.
- **A site is approved once.** The first link for a site shows its host and asks. Only https, or http for `localhost` and `127.0.0.1`. Nothing is sent to a site before the answer.
- **The app registers the `smashclips://` scheme through its installer.** Run without installing, `smashclips-companion --register` does it for the user.
- **Tauri 2.13.0** (released three days before this was written) with the deep-link and single-instance plugins, all pinned exactly; `Cargo.lock` is committed.

**A bug in OBS worth knowing.** Asking OBS over the WebSocket for a list (`GetInputPropertiesListPropertyItems`) crashes OBS 33.0.3 when the list has an item whose value is a null string. Seen for real on Linux with `xcomposite_input` before a window is set. The macOS application list has such an item always (read in the source, not run). So Linux gives the capture a placeholder window first, and macOS uses window mode and never asks for the application list.

**What was tested, and how**

- 98 unit and integration tests (`cargo test` in `companion/`), including the whole feed against a fake site and a fake OBS inside the test suite.
- `companion/docker/run.sh`: OBS 33.0.3 (Arch Linux package) with no screen in Docker. Found, version read, files written, started, WebSocket connected with a password, window listed and captured, `StartStream` made OBS POST its SDP offer with the stream key as bearer token, stop made it send DELETE, OBS closed cleanly.
- `companion/docker/run.sh live`: the same into a LiveKit server and Ingress on a private Docker network. The feed went live at 8000 kbit/s and LiveKit showed H.264 and Opus tracks from the feed's participant.
- The Tauri window was started on a virtual screen with a link as its argument and showed the "trust this site?" question; a second copy handed its link to the first and exited. `cargo tauri build` made a `.deb` whose desktop entry claims `x-scheme-handler/smashclips`.
- The library, command line and tests type-check for Windows (`cargo check --target x86_64-pc-windows-gnu --no-default-features`).

**Not tested: everything that needs a real Windows or macOS machine, and some Linux cases**

- Windows: finding OBS through the registry and the usual folders; the working folder OBS needs; `window_capture` and `wasapi_process_output_capture` settings; `tasklist` and `taskkill`; the Tauri window, the NSIS installer and its scheme registration. The registry keys were read from the OBS 27 installer script; the current installer's script was not found.
- macOS: finding `OBS.app`; starting it through `open -a … --args`; window capture and its sound (believed to be the owning application's only; not run); screen recording permission prompts, which the person must answer in OBS; `pkill`; the link arriving as an event.
- Linux: the Flatpak (`flatpak run --socket=x11 --env=QT_QPA_PLATFORM=xcb`), a real Wayland desktop, a real tray (`--minimize-to-tray` had no tray to go to in Docker), and the fallback to the desktop's own "share a window" dialog when OBS has no window list.
- Any OBS other than 33.0.3. The `global.ini` path for OBS 30.0 and 30.1 is from the source only.
- An OBS that opens on a dialog (after a crash, or a first start on macOS). The companion then says OBS did not answer and leaves it open.

## D31. Deploy testing of the live room, clips and OBS feeds; Discord sign-in dropped (2026-12-01)

**Discord sign-in is dropped for now** (the user, 2026-12-01: "we can deprio discord sign ups entirely"). Email and password is the way in, as built in phase 2 (D20). Sign-up stays invite-only through an admin's invite link: an open sign-up form would let anyone into the archive. Decided alone; to confirm.

**The media server takes the first 4 vCPU, 8 GB size NYC3 will give it:** `s-4vcpu-8gb-amd`, then `-intel`, then the plain one (`SC_MEDIA_FALLBACK_SIZES`). On the morning of 2026-12-01 NYC3 offered the Intel size and refused the AMD one (D8) with "Size is not available in this region"; that evening it was the other way round. The fallback is only used when the Droplet is created.

**`companion/` is left out of the image build's upload** (`.dockerignore`). Its Rust build output is gigabytes, and with it the deploy sat at "Computing plan" without end.

**Checked on the deployed stack** (`clips.elysia.game`, `live.elysia.game`), which until now had only run phase 2:

- `apps/web/e2e/live.mjs --feeds 2`: a whole night with camera, mic and two game feeds; ready 61 s after stopping; a clip in 5 s; a side-by-side clip from the page.
- `apps/web/e2e/live-two.mjs`: two people, every step.
- `apps/web/e2e/obs-feed.mjs`: ffmpeg over WHIP through Caddy's `/w`; passed on three of four runs.
- `companion/docker/run.sh site '<link>'`: the real companion and OBS 33.0.3 (Linux, in Docker) from a link the deployed site handed out: 40 s at 8 Mbit/s, no dropped frames, recorded as a 1920x1080 game track in the assembled session.

- The same against the redeployed stack with the game's sound on Linux (D32): a clip made from the session held the game's 440 Hz tone at -9 dB and the stand-in for room voices (1000 Hz) 33 dB below it, which is what the measuring filter lets through of the first tone.

**Seen once, not explained:** on the first WHIP stream after the deploy (from ffmpeg) the sound was recorded and the picture never arrived. Four later streams, one of them from OBS, were whole. ffmpeg's WHIP output is new and may be the cause; watch for it with OBS.

**The Windows companion is built by GitHub Actions** (`.github/workflows/companion.yml`), because it cannot be built on Linux. The repository is public, so this costs nothing. The installer is unsigned.

## D32. Game sound on Linux (decided alone, 2026-12-01; to confirm)

D30 left Linux feeds with picture only, because OBS 33 has no input for one application's sound on Linux. Now the feed carries the game's sound and only the game's, and the person sets nothing up. The code is `companion/core/src/sound.rs`; the state machine in `feed.rs` calls it.

**Two ways, chosen from what OBS says it has**

1. **A sound device of the companion's own (the default).** When a window is picked, the companion uses `pactl` to load a null sink called `smashclips_game`, move the game's playback streams onto it, and load a loopback from the sink's monitor to the person's default output so they still hear the game. OBS records the monitor with its own `pulse_output_capture` input (`device_id: "smashclips_game.monitor"`). When the feed stops, fails or the window is closed, each stream goes back to the sink it came from and the two modules are unloaded, by the ids `pactl` gave when they were loaded.
2. **The plugin obs-pipewire-audio-capture, when OBS lists `pipewire_audio_application_capture`.** OBS records the application itself (`TargetName` set to the program's name) and nothing is moved or loaded.

Whole-system sound is never recorded. `pulse_output_capture` with no device records the default output, so the input is only ever created with our monitor named.

**How the game's streams are found.** The window OBS lists is `id\r\nname\r\nclass`. `xprop -id <id> _NET_WM_PID` gives its process. A stream is the game's if its process is that one or was started by it (`/proc/<pid>/stat`), or if its program name or application name equals the window's class or title. Streams made through PipeWire's own interface carry no process id (SDL games do this; seen with ffplay), so the stream's client is read too. If nothing matches, the feed goes live with picture only, says so, and lists the applications playing sound; the person picks one in the window, or types its number on the command line, or starts with `--audio-app NAME`. While live the companion looks every two seconds: new streams of the game are moved, and anything else found on the game's sink is sent back to the speakers.

**After a crash.** The sink and loopback live in the sound server, so they outlive a companion that dies; the person keeps hearing the game through the loopback. Every start of the companion (the window, `go-live`, `companion-cli sound`) looks for modules with our sink's name, moves what is on the sink back to the default output and unloads them.

**Choices**

- **`pactl`, not a library.** One program that both sound servers answer, reached through the `System` trait like every other helper, so the logic runs against a fake in tests. `-f json` output is used (pactl 16 and newer) with a fall-back to the text output, read by position because its labels are translated.
- **The loopback's latency is set to 20 ms** (`latency_msec=20`); the module's default is 200 ms, which is an audible lag in a game.
- **If the sound server makes a new sink the default** (PulseAudio's `module-switch-on-connect`), the default is set back at once, and the loopback is given the person's output by name.
- **A stream is moved back to the sink it was on.** Both servers treat a move to the default sink as "no preference", so a game that followed the default follows it again.
- **Sound that cannot be set up never stops the feed.** No `pactl`, no sound server or a refused module means picture only, with the reason shown.
- **No new crates.**

**What was tested, and how**

- 128 unit tests (`cargo test` in `companion/`): matching, moving, putting back, crash recovery, the text fall-back, a server that switches defaults, both ways through the whole feed against a fake site, OBS and sound server.
- `companion/docker/run.sh live`: OBS 33.0.3, PipeWire 1.6.12 with pipewire-pulse, WirePlumber 0.5.19 and pactl 17.0, in Docker with no sound card (a null sink stands for the speakers). The game is ffplay, one process with a window and a 440 Hz tone; an ffmpeg playing 1000 Hz stands for the room's voices. The game's stream moved to `smashclips_game` and the other did not; OBS's log shows it recording `smashclips_game.monitor`; a LiveKit Egress recorded the feed's audio track as published, and it held the 440 Hz tone at -6 dBFS and the 1000 Hz tone below -110 dBFS in three runs (not there); a recording of the speakers at the same time held both at -6 dBFS; after Stop both streams were on the speakers and no module of ours was loaded. The same run first kills the companion with SIGKILL while live, shows the leftovers, and shows the next start removing them.
- `companion/docker/run.sh live plugin`: the same with obs-pipewire-audio-capture 1.2.2 installed. OBS created the plugin's input, nothing was moved, and the recording held the game's tone only (1000 Hz at -110 and -115 dBFS in two runs).
- `companion/docker/run.sh` (no media server): the feed fails to connect, and the sound is put back.
- By hand in the same image: a window owned by xterm with the tone coming from a child process was matched by its process, while another ffmpeg playing at the same time was left alone; `--audio-app "Room voices"` moved that application and not the game.
- Type-checks for Windows.

**Not tested**

- PulseAudio itself. Only PipeWire's PulseAudio server was run. The module names and arguments are PulseAudio's own, but the default-switching guard and the 20 ms loopback have only met a fake.
- A pactl older than 16 (the text fall-back), other than against text modelled on pactl 17's.
- The Flatpak OBS: whether its `pulse_output_capture` reaches the host's sound server (its permissions say it should), and the Flatpak build of the plugin, which its README says may need `flatpak override --filesystem=xdg-run/pipewire-0 com.obsproject.Studio`.
- Games in a sandbox (Flatpak, Steam's runtime) and Proton or Wine games. A sandboxed window reports a process id from inside the sandbox, so matching falls back to names and then to the person picking.
- A Wayland-only OBS (the desktop's own window dialog): the companion learns nothing about the window, so the person always picks the application.
- A real desktop with a real sound card: how the 20 ms loopback feels, and what the two seconds before a newly opened stream is moved sound like. (The sound server remembers where an application was last put, so a reopened stream may start on our sink at once; not checked.)
- The new list in the Tauri window was built, not looked at.
- OBS's own volume meter was not read; the recording made at LiveKit is the evidence that sound arrives.

**Still true after this**

- A companion that is killed leaves OBS running and sending. That is as before (D30); the sound is put right at the next start, OBS is not closed.
- Capturing the browser that has the room in it would send the room's voices, as it would on Windows. The companion does not stop that.

**What a Linux player needs installed:** OBS 30 or newer with WHIP (the Flatpak, or Arch's package), PipeWire with pipewire-pulse or PulseAudio, `pactl`, and ideally `xprop`. The plugin is optional.

## D33. The MicroVM renderer, wired in (decided alone, 2026-12-01; to confirm)

D22 decided where clips render and the proof measured it. This is the wiring. It has run on a development machine, as a process and as the Docker image. **It has not been deployed**: nothing in the cloud was created for it.

**What was built**

- **One clipper, two homes.** `packages/clipper` holds the ffmpeg argument builder (moved from `apps/server/src/clipper/args.ts`), the reading of ffprobe's answer, `redactLinks`, and the job format. The API and `apps/renderer` both import it, so a clip is the same wherever it is made: on one machine the two gave files of the same size to the byte. The proof's own ffmpeg command is gone.
- **The job** (`packages/clipper/src/job.ts`). `POST /render` with `Authorization: Bearer <token>` and `Accept: application/x-ndjson`. The body is `{ version: 1, clipId, request, upload }`: `request` is the in and out points, the layout and a short-lived read link for each original; `upload` is a short-lived presigned PUT link and the headers it must carry. There is no command line in it, and the renderer drops any field it does not know. The answer is a line of JSON every 5 seconds (`{"progress": seconds}`), ending in `{"result": …}` or `{"error", "kind": "render" | "upload" | "internal", "detail"}`. A job that is not taken gets a plain status: 400, 401, or 503 when a render is already running.
- **`ClipRenderingRemote`** (`apps/server/src/clipper/`). The queue, the turn-taking, the recording of every ending and the pick-up after a restart are one function, `makeClipRendering`, shared with the in-process renderer; the two differ only in the step that turns a clip into a file in the bucket. The HTTP client (`rendererClient.ts`) is plain promises.
- **`MediaStore.uploadUrlFor`**: a presigned PUT for one key. The renderer never holds the bucket's keys.
- **Configuration.** `RENDERER_URL` and `RENDERER_TOKEN`, both or neither. Without them clips render in the API process, as before.
- **The stack** (`infra/src/Renderer.ts`), behind `SC_RENDERER` (default on): a container registry (Starter tier) in MKC1, the image built on the deploying machine from `Dockerfile.renderer` and pushed, and a MicroVM with 4 vCPUs, a one-minute idle timeout and `RENDER_WARM_MB=1500`. Its address and access token go to the API service as the two settings above. `SC_RENDERER=off` removes the registry and the MicroVM and the API renders clips itself. `SC_RENDERER_CPUS`, `SC_RENDERER_IDLE` (refused under one minute) and `SC_RENDERER_WARM_MB` change the rest.

**What happens when the renderer does not simply succeed**

| What happened | What the clip does |
| --- | --- |
| It cannot be reached, or answers 401, 403, 5xx or anything else that is not a stream | Rendered in the API process instead. A connection failure and a 404, 502, 503 or 504 are tried once more after 2 seconds first: a MicroVM that has just resumed can answer 404 for a moment |
| It does not start answering within 60 seconds | The same |
| The links for the job cannot be made | The same; the in-process renderer then reports what is wrong with the store |
| ffmpeg fails on the clip there (`kind: "render"`) | The clip fails, with the same fixed phrase as in-process. Rendering it again here would fail the same way |
| The answer stops part-way: the connection drops, or no line arrives for 60 seconds | Rendered in the API process instead. A lost answer says nothing about the clip, and the caller has only a spinner to look at, so the clip should still arrive. The API hangs up first, and the renderer stops its ffmpeg when its caller goes away, so two renders do not normally run at once |
| It made the clip but could not upload it, or reports a file the bucket does not have at that size | The same |
| It is still working when the time limit runs out (thirty times the clip's length, at least five minutes) | The clip fails as "took too long". A renderer that is alive and slow is not helped by starting over on a slower machine |

Members see only the fixed phrases of D25. What the renderer said goes to the server log with signatures removed; the token is only ever put in a request header. A clip that ends up failed has its folder in the bucket emptied, in case the renderer uploaded before its answer was lost.

**Where this differs from D22 and the proof**

- **The image is built from the repository root** (`Dockerfile.renderer`), because it needs `packages/clipper` as well as `apps/renderer`. It installs nothing: both are standard-library code, and the one workspace link is made by hand.
- **The image's base is `node:26-slim`, as the API's is**, so both run the same ffmpeg (7.1 from Debian 13 today). The proof measured Debian 12's ffmpeg 5.1; the timings in D22 were not measured again. The image is about 258 MB compressed, inside the Starter tier's 500 MiB.
- **The image's tag is a hash of its sources.** A MicroVM is replaced when its image reference changes, and that has to be known while the deploy is planned.
- **The registry's name is the stack's prefix and six characters made from the domain**, not a random value, for the same reason.
- **The push is a small resource of its own** (`RegistryImage`), not `Docker.Image`'s `registry` option: that would put the DigitalOcean API token in the stack's state as the registry password. The token is read when the push runs and given to Docker in a throwaway configuration directory.
- **The renderer checks a token itself when given one** (`RENDER_TOKEN`), for running outside a MicroVM. In the MicroVM it is unset: the endpoint checks the caller first, as the proof found.
- **Inputs and the upload must be HTTPS links** unless `RENDER_ALLOW_LOCAL=1`, which local development and the tests set.
- **One render at a time in the renderer** (503 otherwise), matching the API's queue of one. Two at once on one MicroVM is still unmeasured.

**Known limits**

- When the renderer is down, each clip waits about 2 seconds (one more try) before it renders in-process; a renderer that accepts connections and never answers costs 60 seconds a clip.
- A fallback gets its own full time limit, so the worst case for one clip is about twice the limit.
- If a connection drops and the renderer does not notice, it may finish and upload over the in-process file a little later. The picture is the same; the recorded size could be off by a little, and a clip that had meanwhile failed would get a file nobody points at. The upload link stops working a minute after the time limit.
- Replacing the MicroVM (any change to the renderer's sources or settings) gives it a new address and token. Between the old one going and the API service restarting, clips render in-process.

**Tested**

- `packages/clipper/test`: the argument builder's tests, moved with it, and the job format (what is accepted, what is refused, that unknown fields are dropped).
- `apps/renderer/test`: the server with a stand-in for ffmpeg (stream, each failure kind, token, busy, a caller that leaves), and with real ffmpeg on generated media: picture in picture from HTTP inputs, two feeds on a canvas, a missing input.
- `apps/server/test/clipperRendering.test.ts`: the client and `ClipRenderingRemote` against small HTTP servers for every row of the table, the queue, shutdown and restart, and one clip through the real renderer code and real ffmpeg.
- `infra/test/renderer.test.ts`: registry, push and MicroVM through Alchemy's plan and apply against the in-memory API and a stand-in Docker: the order, a no-op redeploy, a new tag replacing the MicroVM, a failed push stopping the deploy, an adopted registry.
- By hand on a development machine: the API with `RENDERER_URL` set, the renderer as a process and then as the Docker image (host networking, so it reached the local bucket), the site walked with `apps/web/e2e/site.mjs` and clips made through the API: game only, game with two cameras and every sound, and cameras only. All decoded end to end. With the renderer stopped, the next clips were rendered in-process and matched the renderer's byte for byte.
- `Dockerfile.server` builds with the new package and the image loads it.

**Not tested until deployed**

- The registry calls against the live API (`createRegistry`, `getRegistry`, `deleteRegistry` exist in the pinned SDK and type-check; only the MicroVM calls were run live, in the proof), a Starter registry in MKC1 created through the API, and what happens if the account already has a registry.
- `docker push` to the registry signed in with the API token from a configuration file, and the build on a machine whose Docker has no buildx.
- The whole stack through `alchemy deploy`: the MicroVM created from the pushed image, and the API service picking up the address and token.
- A real clip from Spaces through the MicroVM with the real arguments: time from paused, cost, and whether the one-minute timeout and the warm memory hold with ffmpeg 7.1.
- The endpoint's own answers to a stale token or a MicroVM that is being replaced. The client treats anything that is not a stream as "render here".

**D33, deployed 2026-12-01.** The registry, image push and MicroVM were created by one `stack:media-off` in under two minutes, with no changes needed. Three clips of a 1080p60 OBS feed made on `clips.elysia.game` were all rendered by the MicroVM (the API's log says "rendered by the renderer"): a 10 s clip ready 11 s after asking, a 25 s clip in 11 s, and the same 25 s clip in 28 s after the MicroVM had been left 150 s to pause. Not tried on the deployed stack: the fallback when the MicroVM is unreachable, two clips at once, and replacing the MicroVM with a new image.

## D37. The media server starts from a prebuilt snapshot (asked for by the user, 2026-12-01)

The media server is created for every game night (D6). Measured on 2026-12-01, a start took 2 min 52 s: 26 s for DigitalOcean to create the server, 1 min 30 s for the bare Ubuntu image to install Docker, and about 40 s to download and start LiveKit, Redis, Caddy, Ingress and Egress. (The "about ten minutes" said earlier came from first deploys that also built the app, and was never re-measured.)

`DigitalOcean.MachineImage` (`infra/src/digitalocean/MachineImage.ts`) builds a Droplet snapshot once: a short-lived build server runs the media server's own cloud-init plus a `docker pull` of every image in `infra/src/media/config.ts`, powers itself off, is snapshotted and deleted. The media server is then created from the snapshot.

- The snapshot's name carries a hash of the recipe, so changing an image version or the setup builds a new snapshot and deletes the old one. A media server that is already running is left on its old image; the next one created uses the new one.
- The snapshot is declared whether or not the media server is on, so `stack:media-off` keeps it. `stack:down` deletes it. `SC_MEDIA_IMAGE=off` goes back to installing everything at each start.
- Nothing connects to the build server: powering off is the signal that it is done. A build that fails part-way still powers off and is snapshotted; the server made from it then downloads whatever is missing, so the cost of a bad build is a slow start, not a broken night.
- Snapshots cost $0.06 per GB a month.

**Deployed and timed 2026-12-01: it saved 18 seconds, not the two minutes expected.** The snapshot is 8.1 GiB and took 5 min 29 s to build. A start from it took 2 min 34 s against 2 min 52 s: the containers start in 4 s instead of about 40 s, but DigitalOcean takes 58 s to create a Droplet from the snapshot (26 s from its stock image) and the server still needs 58 s to boot and report ready. About two minutes looks like the floor on DigitalOcean.

Two faults found while switching over, both still open:

- The deploy cannot replace a running media server. The Droplet was replaced, but the resources after it (`MediaReady`, the Docker context, the containers) planned as unchanged because their inputs were not known at plan time (`changed` in `digitalocean/common.ts` never plans a replace on an unknown), leaving the local Docker context on the old address and the next plan failing. Repaired by hand (context repointed, `stack:media-off`, `stack:up`). Until fixed, change the media server's image or setup only while it is off.
- A session still "recording" when its media server disappears stays "recording": the sweep (D27) only looks at "assembling" sessions. Ended by hand with "Stop for the night", after which the sweep deleted it.

## D34. The Smash module, without vision (decided alone, 2026-12-01; to confirm)

Phase 6 minus everything that needs footage: the events, the rules that turn a detector's observations into events, corrections, stats, ratings, highlights and the pages. There is no detector yet. The rules are driven by synthetic observations in tests and in a seed.

**Where things are**

- **The observation spec is `packages/modules/smash/src/observations.ts`.** It is what the detector is written against: the kinds (`go`, `game-set`, `hud`, `stage`, `ko`, `ko-credit`, `results`, `screen`), their data as Effect Schemas, what each one does, and what the rules expect of a detector. An observation is `{ kind, at, data }` with `at` in seconds on the feed's own timeline. `go` and `game-set` carry no data, so sound can report them as well as a picture.
- The module is `packages/modules/smash`: `rules.ts` (which events an observation leads to; every number of seconds is in `TIMING`), `events.ts`, `state.ts` (a match's stream folded), `view.ts` (a match as shown), `stats.ts`, `highlights.ts`, `correction.ts`, `names.ts`, `synthetic.ts` (a stand-in detector).
- What any game's detector needs is in the core: `packages/core/src/detection.ts` (the detection log, match ids across runs, supersession, an in-memory version for tests) and `matchRuns.ts` (the core's own fold of a match).
- On the server: `services/Detection.ts` and `detection/DetectionDirect.ts` (the entry point), `smash/` (projection, reads, API handlers), `modules/installed.ts` (the one list of installed modules), `seed/smashNight.ts`.
- On the site: `apps/web/src/modules/index.ts` (the seam) and `features/smash/`.

**The entry point is a service, not a route.** `Detection.observe({ sessionId, feedId, runId, moduleId, offsetSeconds, observations })` takes a batch from one run on one feed, adds the feed's offset, and applies the module's rules. `Detection.supersede({ sessionId, runId })` makes that run the one that counts. The detector will run inside the cluster, so it calls the service directly; no HTTP route was added and nothing new is reachable from outside. If the detector ends up in another process, a route with a shared secret has to be added then.

**Events**

- The module's own, all version 1: `smash/PortRead` (something read off one meter for the first time: the port, colour, name, player, character, stocks), `smash/StageRead`, `smash/KO`, `smash/KOCredited`, `smash/ResultsRead`. Every one carries its run id.
- The core gained three: `MatchDetected` (a run found a match starting at a time), `SessionModuleSet` (a night with no module turned out to be a night of this game: the first observations claim it), and a new stream kind, `detection/<session id>`, which holds `MatchDetected` and `DetectionRunSuperseded`. It exists so that "which run found which match" has one writer per session.
- `MatchCorrected.fields` got meanings. The core reads `deleted`, `mode`, `startedAt`, `endedAt`; Smash reads `smash/stage`, `smash/ports` (player, character, team, or removed, per port) and `smash/places`.

**The rules, in short** (the spec has them in full)

- Meters appearing make a game *pending*; the `go` within 20 s starts it at the time of the `go`. With no `go`, the next thing seen 10 s or more after the meters appeared starts it at their time. A `go` alone starts a game too.
- The end is `game-set`; failing that the results screen, any screen that is not the game, or the next `go`. Nothing ends a game in its first 10 s.
- Mode comes from the meters: two is 1v1, three is free-for-all, four is 2v2 when the colours pair up.
- A nickname is matched exactly (ignoring case and spacing) or to the closest known one within one edit per four characters, and never when two people are equally close. No match is a "who is this?".
- A KO is a `ko`, or is worked out from a stock count that dropped (marked as inferred). Credits are paired with KOs within 3 s when a match is shown; in a two-player game an uncredited KO is assumed to be the other player's.
- The results screen wins over what was seen during the game: who played, characters, placements, KOs, falls. The page says where the two differed.
- Tolerant of: repeats (by idempotency key, and by time for the same thing reported twice), observations up to about five seconds out of order, any batching, a late observation (filed under its game by time), missing `go`, `game-set`, `ko` and `ko-credit`, unknown kinds and data that does not fit (skipped).
- Strict about: the first reading of a character, colour, stage and starting stock count stays; a stock count read too low becomes a KO only a person can remove; a meter that first appears more than 20 s into a game is ignored; a stage read that arrives before anything else of its game is dropped; two games with nothing at all between them are one game.

**Runs and duplicates**, as DESIGN.md asks: every event carries its run id and the observation's idempotency key (run + feed + time to the millisecond + kind, plus the port for KOs). A run that finds a start within 15 s of one another run found reuses that match's id. `supersede` writes `DetectionRunSuperseded` to each match the old runs found and then to the detection stream; read models drop the old runs' events, a match only they found is no longer a match, and corrections stay because they sit on the match's stream. A batch or a supersession that stopped half way is finished by sending it again.

**Choices, and where this differs from DESIGN.md**

- **Stats and ratings are computed when read, not kept in tables.** The Smash projection keeps one row per match (the fold of its stream). Match lists, the "who is this?" queue, records and ratings are plain functions over those rows. A fix to an old game changes every rating after it, so ratings have to be replayed from the first game anyway; doing it on read makes "rebuilt on corrections and supersession" true with nothing to rebuild. DESIGN.md's `records` and `ratings` tables do not exist. This is fine for a friend group's few thousand games; if it gets slow, cache by the projection's position.
- **Who a nickname belongs to is decided when a match is shown**, from the nicknames known today. Answering a "who is this?" only links the name, and every old game follows. The player matched when the game was read is recorded too (`PlayerIdentified`, and on `smash/PortRead`) and is used when today's names give no answer.
- **OpenSkill** is `openskill` 5.0.1 (`rating`, `rate` with `rank`, `ordinal`), pinned in the catalog. One rating across all modes; teams in 2v2. The table shows the ordinal (skill minus three times the doubt). A game is rated only when it has a place for every player and every player is known; a game with a "who is this?" in it is rated once that is answered.
- **A match with no winner is a match.** Placements come from the results screen, else from the stocks lost when exactly one side is left standing, else there are none. A person can set them, or say "nobody knows".
- **Who may fix what.** Any member may fix a match, as any member may add markers and make clips: a fix is an event with their name on it and can be fixed again. Saying who a nickname belongs to, and adding a guest, is for admins, because it changes a person in every session.
- **Deleting a match is a correction** (`deleted: true`). The match leaves the generic lists and the stats, stays listed on the session page under "Deleted games", and can be put back.
- **The core's module interface grew** by `detection` (the rules: `initial`, `evolve`, `decide`, `keyPart`, `sameStartSeconds`) and a second argument to `highlights` (the session's tracks and the known players). The stub module and sessions with no module are unchanged.
- **A session's answer now carries `highlights`**, computed by the server from the module's hook. The viewer turns each into a suggested clip next to the marker ones (D28). Every KO is one, 8 s before to 3 s after, with the game and the cameras of the two players.
- **Smash has its own HTTP API definition** (`packages/modules/smash/src/api.ts`, under `/api/smash/`), served next to the core's, so the core's API names no game.
- **Module events on match streams are passed over by the core's commands.** A module's events are named `<id>/…`; `execute` skips types with a slash when it folds a stream, so "end match" still works on a stream with `smash/KO` in it.
- **The matches projection was rebuilt** (migration `0003_detector_runs`): it now keeps a fold per match and follows runs, supersession and corrections.

**The seed.** `node apps/server/src/app/seed-smash.ts` writes a ten-minute night through `Detection.observe`: six games (1v1, free-for-all, 2v2), a live run that is late on a "GO!", misses a third of the KOs, lacks one results screen and sees a game that was never there; one misread fighter fixed by hand; then an offline run that replaces the live one. The nicknames are the group's (shelly, szunami, pprct., and tk); two are left unknown for the queue. `--stage live` and `--stage offline --session <id>` do the two halves separately.

**What was tested, and how**

- The rules: scenario tests for every kind, and properties over 60 seeded random nights each (clean nights, everything sent twice, any batching, repeats with jitter, missing splashes and KOs, meters lost entirely, five seconds out of order, nonsense, a run replacing another).
- The entry point on an in-memory log: what it writes, repeats, a failure injected at every append of a batch and of a supersession followed by a retry, three senders at once.
- Projections and the API on a real Postgres over real HTTP (`apps/server/test/smash.test.ts`): the seeded night from live run to offline run, fixes, who-is-this, a rebuild of both projections giving the same answers, a deleted session.
- The pages with fake API clients, and the whole thing in Chromium (`apps/web/e2e/smash.mjs`) against a local API, Postgres and bucket.

**Waiting for the detector**

- Everything in the spec is untried against real footage: whether meters, stock icons, names and the results screen can be read that well, and whether the timing numbers in `TIMING` suit real games. Expect them to change.
- The live scoreboard pushed to the room, the detector singleton and the offline workflow that call `Detection`, and the results-screen frame kept per game (`sessions/<id>/frames/`).
- Damage over time: a `hud` may carry percent, and only a KO's percent is kept.
- Timed matches, items, more than four players, and the same person on two ports are not handled on purpose.

**Known gaps**

- A nickname cannot be taken away from a person, only given to someone else (there is no event for unlinking), and linking a name back to a player who had it before does nothing.
- After a fix the session page's suggested clips and timeline marks are from before the fix until the page is reloaded.
- The answer to a fix is read back from the projection, so it relies on the read side catching up within two seconds.
- Known nicknames are read from the read side once per batch; one linked in the same instant can be missed by the detector's own matching (the pages match names again anyway).

## D35. Vision groundwork: a Rust library behind Neon, run in a supervised child process (decided alone, 2026-12-01; to confirm)

Phase 6 opens with two spikes. This is the one that needs no Smash footage: "test async Neon exports under load plus a deliberate native crash". The measurements, with the scripts that repeat them, are in `docs/spikes/vision-neon.md`. No detector for any game exists yet; `packages/modules/smash` is another piece of work.

**What exists**

- `crates/vision`: the detector interface, a registry keyed by module id, the Neon binding, and one game-agnostic detector, `test-pattern`, which reads a marker burned into generated video and hears a tone in generated sound.
- `packages/vision`: the typed wrapper (`createDetector`), the offline pass over a recording with ffmpeg (`analyzeRecording`), and a supervised worker process that runs it (`startVisionWorker`).
- `packages/vision/Dockerfile`: an image that builds the addon and runs the worker.

**Decisions**

- **A detector takes picture, sound or both, and says which.** DESIGN.md's interface is "frames from a feed in, observations out". The group's current site finds a game's start and end by sound, so sound is in the interface from the start: `wants()` returns the video a detector asks for (rate, size, pixel format, a region of the picture as fractions) and the sound (mono, a sample rate). Whoever feeds it converts the feed to that.
- **Observations are `{ kind, at, data }`**, `at` in seconds on the feed's own timeline, `kind` and `data` the module's own. They cross to Node as JSON text.
- **Neon 1.1.2, pinned, with `Cargo.lock` committed.** Every export returns a promise; each feed has its own Rust thread and a bounded queue, and a push beyond the queue is refused, not kept. A Rust panic is caught and fails that detector only.
- **Frames are lent to Rust, not copied, where the caller can promise to leave them alone** (the offline pass can); otherwise they are copied once. Sound is always copied: it is 32 kB a second.
- **The addon is built by a script, not by `pnpm install`.** `pnpm check` passes without Rust; the vision tests then show as skipped, with the reason. The addon is not committed.
- **Vision runs in a child process that a supervisor watches** (divergence from DESIGN.md, which relies on a separate cluster runner pool; D23 deferred the pools). An abort or a segfault in native code kills only the child: the caller gets an error naming the feed and the signal, a new child is started, and the next job runs. A detector that stops answering is killed after a timeout. A worker *thread* does not give this: the same crashes there killed the whole process. When the cluster pools arrive, the child process still earns its place inside a vision runner, because it turns a crash into one failed job instead of a restarted runner.
- **The child reads the recording itself**, with ffmpeg, so no frame ever crosses between processes; only observations do.
- **The offline pass uses one ffmpeg for the picture and one for the sound.** LiveKit records sound to its own file anyway, and a detector that wants only sound then never decodes a picture: an hour of sound took 2 to 7 seconds, against minutes for the picture.
- **Detectors should ask for `gray8` and a small size or region unless they need colour.** ffmpeg's conversion to full-size `rgb24` is the slowest step of the offline pass, slower than decoding.

**Where it should run** (recommendation; nothing is deployed)

- **Offline pass: in the MicroVM, next to the clip renderer (D22)**, from the same kind of image (Node, ffmpeg, plus the addon), behind an interface so the app server can run it instead. It has the same shape as a render: links to the originals in, a streamed answer out, per-second billing, nothing left running. A sound-only detector is cheap enough for the 2-vCPU app server, in the supervised child; that is the fallback and the way to start.
- **Live pass: on the media server**, which exists on game nights and is where LiveKit is, as DESIGN.md says.

**Not built:** the live pass (`@livekit/rtc-node`). The spike report says how it plugs into the same detector interface and what it still needs: a way to cut and scale live frames to what the detector asked for, and a mapping from live time to the recording's time.

**To confirm:** sound in the interface; the child process as the stand-in for the vision pool; the MicroVM for the offline pass (it needs cloud resources, so it waits for the user, as the renderer does).

## D36. The Smash detector, first version (decided alone, 2026-12-01; to confirm)

A first real detector exists: `crates/smash-detect`, built from the one night of footage there is (2026-11-30, 30 games). It reads a recording through ffmpeg pipes and prints timed observations as JSON lines. On that night it finds all 30 games, their players, characters, KOs and results. What was measured, how, and where it fails is in `docs/spikes/smash-detector.md`; the short version is that it works on the night it was built from and has not been tried on another night or on a feed that has been through the room.

This is phase 6 work done early. CLAUDE.md says no Smash or detector code before phase 6; this was asked for as a spike on footage ahead of that, the same way phase 6 itself begins with spikes. It lives in its own crate, nothing else imports it, and nothing in phases 1 to 5 depends on it.

**Choices**

- **Its own crate and Cargo workspace**, apart from the generic vision plumbing another agent is building. The readers take plain RGB frames and PCM samples; only two files know about ffmpeg. An adapter joins the two later.
- **Sound and picture both, merged.** A start or end is one observation that says whether it rests on the countdown or "GAME!" being heard, the splash being seen, or both. When both are there the sound gives the time (it is about 0.2 s nearer the truth for "GAME!", whose splash fades in).
- **Templates cut from footage, no OCR and no trained model.** Every reading is a small picture compared with the same place on screen, or a colour test. Three pinned crates (`png`, `serde`, `serde_json`); the FFT is 40 lines of our own.
- **Stock icons are learned per game**, from the first three seconds, so no icon library is needed.
- **The reference data is in git** (about 2 MB of small PNGs and two sound fingerprints), with the script that rebuilds it from the footage. The footage is not.
- **Five frames a second at 1280x720.** The whole night takes a little over three minutes; ffmpeg's decoding is nearly all of it.
- **The observation vocabulary is the detector's own** (`screen`, `go`, `game-set`, `hud`, `ko`, `percent`, `results`), written down in `crates/smash-detect/OBSERVATIONS.md`. It has to be reconciled with the Smash module's schemas, which were being defined at the same time.

**Where this departs from DESIGN.md**

- **Names are not read as text.** DESIGN says OCR, fuzzy-matched to known online names. Here a nickname is known by a picture of its name plate, cut once from footage; an unseen nickname reads as "unknown" (which is the "who is this?" prompt DESIGN wants), but it cannot be matched to a name somebody typed in. With a handful of players this is simpler and was right 66 times out of 66. If typed names have to work, a small glyph reader for the name plate is the next step.
- **Start and end also come from sound.** DESIGN lists the splashes and the HUD. The old site's idea of fingerprinting the countdown and the "GAME!" call was kept as a second witness.
- **Mode cannot be told from meter colours alone.** DESIGN says matching colours in pairs mean 2v2. This group plays team battles with teams of one, so three players show red, blue and green and the victory banner says "RED TEAM". The detector reports the colours and calls three different ones "ffa".
- **"The results screen always wins" needs a fallback.** In 2 of 30 games nobody called the results panels up and no placements were ever on screen. The player left with stocks when "GAME!" is called was the winner in all 30 games, and is reported with every `game-set`.
- **Not done:** stage, who scored each KO, the detailed results (KOs, falls, damage), four or more players. Five frames a second, not four.

**Things found that matter beyond the detector**

- The old site's `session.json` has the mode wrong for 2 of 30 games (unlabelled games default to "1v1"; two were three-player), and its start and end markers sit 3.58 s before "GO!" and about 1.27 s before "GAME!". Anything that imports its games should not trust `mode` or treat `end` as the end.
- Characters are read from the HUD portrait, and every costume needs its own portrait (a Mii one per team colour): 30 portraits for 26 characters after one night. The versus screen before each game prints the character's name whatever the costume and would be a steadier source.

**What was tested, and how**

- **The whole night against what is known of it** (`smash-eval`, re-runnable; a skip message without the footage). All 30 games found, none extra, every start and end by both sound and picture. Players 66/66 ports and characters 66/66 against by-eye readings of all 30 games (of those, 62 and 36 are in games the templates were not cut from); the 12 games people labelled agree too, and all 8 labelled winners. Placements 28/28 where results were shown. KO lists fit every game's outcome (153 KOs); 16 picked at random were checked by eye, all real, timed within 0.3 s. Damage numbers: 48 of 48 picked at random were right.
- **Honest limits of those numbers:** one night, the same night the templates and sound references came from; thresholds were chosen looking at all of it; "other games" is the only hold-out there is.
- **Worse feeds** (`eval/feed-quality.sh`): three stretches re-encoded at 720p 7, 2.5 and 1.2 Mbit/s and 540p 1.5 Mbit/s with Opus sound. Players, characters, starts, ends and results were the same at every quality. KOs were not: 26 of 26 at 7 Mbit/s, one mistimed at 2.5, and at 1.2 five of 26 lost or mistimed with seven false ones. "GAME!" by sound lost most of its margin at Opus 32 kbit/s and missed one of five (the picture still caught it).
- 24 unit tests and 4 tests on small real crops (`cargo test`, no footage needed). `pnpm check` passes.
- 192 s for the 114-minute night with four decoding threads.

**Not tested**

- Any other night, console or capture setup; a feed that has been through the room and re-recorded; dropped frames, resolution switches, packet loss.
- An unknown player or character for real (only shown indirectly: no second-best label ever came near being voted in).
- Four or more players, a free-for-all that is not teams of one, timed battles, other languages.
- The crate inside the vision runner or behind Neon.

## D39. Durable work runs as Effect workflows (decided by the user, 2026-12-02)

The owner decided it: work that must survive a restart runs as Effect workflows. Until now the project had put them off (D23) and grown its own stand-ins: a dispatcher with a semaphore for clip rendering, `resumeUnfinished` at start-up, an in-process session assembler with `resumeAssembly`, and a sweep that looked for stuck sessions every minute (D27). Those are gone. Clip rendering and session assembly are workflows, and a third, for ended matches, is there as the pattern for the next jobs.

**What this supersedes**

- **D23**, in part. Its reason for deferring was that "an entity-backed API has to run inside Alchemy's own service runtime (Bun) to get entity clients". That is true of *Alchemy's* cluster wrapper (`@alchemy.run/effect-cluster`: its `Cluster.Workflow` binds an implementation to a pool, and Alchemy generates the runner's entry point). It is not true of Effect's cluster: the API process can be a cluster of one. Commands still go to the event log directly, as D23 says; only the durable work moved.
- **D26**: "Assembly runs in the API process, one session at a time, and resumes at start-up" is now "is a workflow in the API process".
- **D27**: the once-a-minute sweep is removed. Its rules live on as the first steps of the assembly workflow (below). The known gap "a recording that finishes after assembly has read the session is not in the session" stands.
- **D33**: "the queue, the turn-taking, the recording of every ending and the pick-up after a restart are one function, `makeClipRendering`" is now the clip workflow. Every row of D33's table still holds.

**Where the modules are, and what they are** (Effect 4.1.7, read in `node_modules/effect/src`; nothing is under `effect/unstable`, which does not exist, as D4 found)

- `effect/workflow/Workflow`: `Workflow.make(name, { payload, success, error, idempotencyKey })`, `.toLayer(body)` to register it, `.execute(payload, { discard })`, `.poll`, `.resume`, `.interrupt`; `Workflow.addFinalizer`, `Workflow.withCompensation`; the annotations `Workflow.SuspendOnFailure` and `Workflow.CaptureDefects`.
- `effect/workflow/Activity`: `Activity.make({ name, success, error, execute })`, `Activity.retry`, `Activity.idempotencyKey`, `Activity.raceAll`.
- `effect/workflow/DurableClock` (`sleep`), `DurableDeferred` (a signal a run waits on), `DurableQueue`.
- `effect/workflow/WorkflowEngine`: the engine's interface, and `layerMemory`, which keeps nothing.
- `effect/cluster/ClusterWorkflowEngine`: the one durable engine in the package. It needs `Sharding` and `MessageStorage`.
- `effect/cluster/SingleRunner`, `SqlMessageStorage`, `SqlRunnerStorage`, `ShardingConfig`, `Runners.layerNoop`, `RunnerHealth.layerNoop`: what a cluster of one process is made of.

**How the engine is hosted, and why**

The API process hosts it (`apps/server/src/workflows/engine.ts`): a single-runner cluster with SQL storage on the Postgres the site already uses, through the `@effect/sql-pg` client it already has. No second process, no port, no Alchemy runtime. It is `SingleRunner.layer` written out, for two reasons: the tables are named `workflow_engine_*` instead of `cluster_*` (the stack's database also holds the phase 1 cluster's tables, and two clusters on the same tables would take each other's work), and the settings come from code rather than `SHARD_*` environment variables.

This was proved before anything was built on it: a script with one workflow was killed with SIGKILL inside each of its two activities and a timer, and finished after each restart with the completed activity not repeated. A 45-second activity ran once (longer than the 35-second shard lock, the 10-second idle limit and the 10-second poll). A second process over the same database ran nothing while the first held the shards.

The cluster has no cluster to coordinate: one always-on app server. If a deploy overlaps two copies of the API, each shard is held by a Postgres advisory lock that the database releases when its holder's connection goes, so one of them runs workflows and the other only stores requests for it.

**What the engine promises, and where it stops** (each is a test in `apps/server/test/workflowEngine.test.ts`)

- **A run is its key.** `idempotencyKey` gives the execution id; starting a workflow again with the same key is the same run, from anywhere, at any time, including after it has finished. Keys here are the id of the thing: the clip, the session, the match.
- **A finished step is not repeated.** An activity's result is stored under the run and the activity's name. When the body is replayed (after any wait, and after a restart) it gets the stored result.
- **An unfinished step is repeated: at least once, not exactly once.** A step that was at work when the process died has no stored result and runs again from its start. So every step here is safe to do twice: commands carry an idempotency key, files go to the same key. A render that was cut off is rendered again; that cannot be avoided.
- **The body is replayed from the top**, so it must take the same path given the same stored results. It holds no clock, random number or read of its own: those are in steps.
- **Code that changes under a waiting run.** The new body is replayed against the old run's stored results, matched by step name. A step the new code still has gets its stored result and does not run. A new step runs. A renamed step runs again. A stored result that no longer fits the step's schema stops the run as failed rather than being used. So: never reuse a step's name for different work, only add optional fields to a payload, and for a change that old runs cannot survive, register it under a new workflow name and keep the old one until its runs are done.
- **Failure.** The workflows are marked `SuspendOnFailure`: a step that fails does not end the run. It is parked, shows as failed with a one-line reason, and waits for a person. `Workflow.resume` runs the failed step again. Tries inside a step (`attempts`) are in memory; `Activity.retry` is not used, because its failed tries are stored and a resume replays them.
- **Waiting.** `DurableClock.sleep` over 60 seconds is a row in the database with a due time, found by the engine's poll (every 5 seconds here). Up to 60 seconds it is a sleep held in memory inside a stored step: exact, and started over if the process dies during it.
- **Compensation.** `Workflow.addFinalizer` runs when a run ends for good, and only then. The clip workflow uses it: an abandoned clip is recorded as failed and its folder emptied.
- **Interrupting.** `interrupt` takes effect when the step at work finishes; it does not cut a step off. (`interruptUnsafe` does, and skips the tidying. It is not used.)
- **No limit on how many runs are at work**, and none is offered. The limits here (one clip at a time, one piece of media work at a time) are semaphores inside the steps. That is sound with one process.
- **Shutdown.** On SIGTERM the engine gives steps at work 5 seconds (`shutdownGrace`), then interrupts them; they run again at the next start. A deploy during a render no longer fails the clip, which it used to.

**The pattern** (`apps/server/src/workflows/`)

- `engine.ts`: the engine.
- `steps.ts`: `step({ name, success, execute, attempts })` makes an activity the way every workflow here wants one. Its failure is cut to one line with link signatures removed before it is stored. `Attempt` and `runKey` are the payload field and key every workflow uses.
- `triggers.ts`: **domain events start workflows.** A trigger names an event type and what to start. It reads the log in order and keeps its position in `workflow_triggers`. The position is saved after the start, so a crash in between starts the run again, and the run's key makes that harmless. A request handler may also start the run itself so the site answers sooner; the trigger is what makes it certain. This is what replaced "at start-up, look for what is unfinished". A new trigger begins at the start of the log (clips and sessions: unfinished work from before is adopted, and the workflows skip what is done) or at its end (matches: switching the feature on does not reach back).
- `runs.ts`: the admin's view and actions.
- `installed.ts`: the list of workflows and triggers, and the four steps to add one.

Workflow bodies are thin: which step follows which. The decisions are plain functions with their own tests (`clipper/ClipRenderingInProcess.ts`, `ClipRenderingRemote.ts`, `assembly/plan.ts`, `assembly/finish.ts`, `matches/watchable.ts`), and the event log is still written only through the command services.

**Nothing secret is stored.** What a step returns is persisted, so steps return keys and numbers. Links are signed inside the step that uses them (`ask-renderer`, `render-here`, `measure`, `preview`) and never leave it; the renderer's token is only in a request header; what ffmpeg said goes to the log, not into a result. Tests search everything the engine stored for signatures, links and the token.

**The workflows**

*`ClipRender`* (`clipper/ClipRenderWorkflow.ts`), one run per clip id, behind the unchanged `ClipRendering.start`.

| Step | What it does | Stored |
| --- | --- | --- |
| `find` | waits for the read side to show the clip; is it waiting to be rendered, and can it be | the bucket key, or skip, or the reason it cannot |
| `ask-renderer` | with a renderer configured: takes its turn, signs the links, sends the job, within the time limit | rendered (sizes), failed (fixed phrase), or "render here" and why |
| `check-upload` | is a file of the reported size in the bucket | yes or no |
| `render-here` | takes its turn, signs links, runs ffmpeg into a temporary file, uploads, within its own time limit | rendered or failed |
| `record-result` | `ClipCommands.complete` | recorded, or refused and why |
| `clean-up` | empties the clip's folder | nothing |
| `record-failure` | `ClipCommands.fail` with a fixed phrase | nothing |

Kept from before: one clip at a time (one semaphore shared by both rendering steps), links signed only when the turn comes, the time limit (a fallback gets its own, as D33 says), the fixed reasons of D25, an uploaded file deleted when recording it is refused. Changed on purpose: a render cut off by shutdown is no longer recorded as "rendering was interrupted" but rendered at the next start; when the event log itself cannot be written, the run is parked with the file kept instead of the file being deleted; which of two clips started together goes first is no longer fixed.

*`SessionAssembly`* (`assembly/SessionAssemblyWorkflow.ts`), one run per session id, behind the unchanged `SessionAssembly.start`, and started by `SessionEnded`.

| Step | What it does |
| --- | --- |
| `look/<n>`, `wait/<n>` | looks at the session and LiveKit, and waits before looking again: 15 s while the room records, 5 s to settle before assembling, 60 s between the two looks that must both find a night empty |
| `delete-empty` | deletes a night that recorded nothing |
| `tracks` | fixes the set of recordings for this run |
| `measure/<track id>` | ffprobe, through a link |
| `preview/<track id>` | encodes and uploads one preview |
| `record` | `SessionCommands.assemble` |

A recording that cannot be read or encoded is left out, as before. A preview that cannot be saved fails that step, and continuing the run tries that track alone. No readable recording, no preview at all, or files in the bucket that were never reported park the run with the reason.

*`MatchWatchable`* (`matches/MatchWatchableWorkflow.ts`), one run per match id, started by `MatchEnded`, off unless `MATCH_WORKFLOW=on`. `source/<n>` waits (two minutes at a time, a real durable timer) until the match's recordings are there, which today means its session is assembled. `encode-range` asks for a clip of the whole match under an id made from the match's id, and `highlights` for a clip of each of the match's highlights from the game module (five at most); each clip is rendered by `ClipRender` as a child run. The file's header says how each step changes when recordings arrive in short pieces during the night: `source` becomes "do the pieces cover the match yet", and that is the only step that knows.

**What was removed, and what stayed**

- Removed: `makeClipRendering` (the dispatcher), `ClipRendering.resumeUnfinished`, `SessionAssembly.resumeUnfinished`, `resume` and `resumeAssembly` in `app/layers.ts`, `SessionAssemblyInProcess.ts`, `livekit/sweep.ts`.
- Stayed, because the engine does not do its job: the semaphores (the engine has no limits), the in-step retries for a track, and the webhook handler's own five-second wait and its `SessionAssembly.start` (`livekit/sessionWebhooks.ts`, not touched). The last is now redundant with the trigger and harmless: it starts the same run.

**Storage**

- `workflow_engine_messages`, `workflow_engine_replies`: every run, step, timer and signal, and their results. `workflow_engine_runners`, `workflow_engine_locks`: the cluster's own. Created and migrated by Effect's storage layers when the engine starts, with their own history tables `workflow_engine_migrations` and `workflow_engine_runner_migrations`. Their shape is Effect's, tied to the pinned version.
- `workflow_triggers`: one row per trigger. Ours, migrated by `migrateTriggers` with `workflow_trigger_migrations`, like the event store's and the read side's.
- All of it is created at start-up by the role the site already uses. Nothing is ever deleted from the engine's tables: a clip is under ten rows, a night a few dozen. `MessageStorage.deleteProcessed` exists for when that matters.

**Operating it**

- `GET /api/admin/workflows` (admins only): the newest 200 runs with status (`running`, `waiting`, `failed`, `done`, `abandoned`), the reason or outcome, the latest step and two times; and each trigger's position against the end of the log. A trigger that stays behind is stuck on a start that fails.
- `POST /api/admin/workflows/<workflow>/<executionId>/resume`: a failed run goes on from its failed step.
- `…/abandon`: the run ends at its next step boundary; its tidying runs.
- `…/restart`: a new run for the same thing, from the first step. Every payload carries an `attempt`, the key includes it, and a restart is attempt n + 1. The old run stays in the list; one parked as failed is abandoned first. It is not "wipe the old run and start it again" because that was tried: the engine keeps a run's signals in memory for a while after it stops, and an abandoned run restarted under the same id was interrupted at once by its own old signal.
- There is no page for this yet. `docs/RUNNING.md` has the curl lines and the SQL for the same list.

**Tested**

- `workflowEngine.test.ts`: the promises above on a toy workflow, on a real Postgres.
- `workflowDurability.test.ts`: the event log, commands, projections and engine all on Postgres. For every step of all three workflows, a server is stopped once before the step's work and once after it but before its result is stored, a second server is started on the same database, and the outcome must be there exactly once: one `ClipRendered` or `ClipFailed`, one file, one `SessionAssembled`, one `SessionDeleted`, three clips for a match, one run. Also: started many times at once from two servers; requested while no server ran; parked, continued, abandoned; nothing signed in the engine's tables.
- `clipperRendering.test.ts`, `assembly.test.ts`: the existing tests of every failure rule, now through the workflows. `assemblyFinish.test.ts`: the sweep's cases as durable waiting.
- By hand, on a development machine (local Postgres and bucket, real ffmpeg): `apps/web/e2e/site.mjs` passed, its clips made by the workflow. A 240-second clip was asked for and the API killed with SIGKILL 1.9 seconds later, in `render-here`: the log held `ClipRequested` only and the folder was empty; 13 seconds after the API was started again the clip was ready (117 MB, one file, one `ClipRendered`, one run). A night of four ten-minute recordings was ended and the API killed in its first `preview` step: the four measurements were already stored, and 54 seconds after the API was started again the session was ready with its three previews and one `SessionAssembled`. With `MATCH_WORKFLOW=on`, a seeded Smash night got 7 match runs and 19 clips in about half a minute.

**Limits and what is not tested**

- Not deployed. Untested there: the engine's tables being created by the stack's database role next to the old `cluster_*` tables, two copies of the API during a deploy, Docker's stop against the 5-second grace, and the engine's polling on the small app server (a query every 5 seconds, 300 advisory locks held).
- SIGKILL leaves what any SIGKILL leaves: the ffmpeg child keeps running until it finishes into a temporary directory nobody reads, and that directory stays. The second render does not wait for it.
- The stop-in-every-step tests interrupt a server; they do not kill a process. The process kill was done by hand, at two points.
- A run parked as failed stays "rendering" or "assembling" on the site until an admin acts, and nothing tells the admin. The sweep retried a failed assembly every minute for ever; a parked assembly waits. Storage trouble is tried three times in the step before that happens.
- A recording left out of a night because it could not be read stays left out when the run is continued; only a restart measures it again.
- The match workflow makes its clips from whichever detector run ended the match first. A later run that moves the match's times, or drops the match, does not change them. The whole match is cut off at ten minutes, the longest a clip may be.
- `interrupt` waits for the step at work, so abandoning a run in the middle of a long encode takes until the encode ends.
- The engine's modules are marked unstable in 4.1.7, and `runs.ts` reads the engine's tables directly: both need a look on every Effect upgrade.

## D38. A mediasoup relay that records, to replace LiveKit (spike)

Asked for by the user, 2026-12-02. A spike only: nothing here is deployed and nothing in the server, web app, companion or infra was changed. Report with every measurement: `docs/spikes/mediasoup-relay.md`. Code: `apps/relay/`.

**Why.** LiveKit needs a 4-vCPU media server that is created for each night (D6, D37), with Egress as a separate recorder and Ingress for OBS. The user wants one small server that is always on: each person uploads each stream once, the relay fans it out and records every track itself without re-encoding. This sets aside DESIGN.md's choice of LiveKit and its two-server plan; DESIGN.md is not yet edited.

**What the spike found: it works, with conditions.** Browsers (mediasoup-client), ffmpeg and a real OBS driven by the unchanged companion (WHIP) published into a Node relay on mediasoup 3.32.2; every track was recorded twice, bit-identical to what was sent; picture and sound from one instant landed within 7 ms across publishers; a time range was cut from storage mid-recording. A five-person night cost a quarter to a half of one desktop core and under 450 MB, in three processes.

**Choices made in the spike** (the user decided the first three as it went):

- **Node, not Rust.** mediasoup's Rust crate is complete and released with the Node package, and hands packets to our code two to three times more cheaply (2.4% against 5 to 7% of a core for a whole night's packets), but must compile the C++ worker itself (Python, pip, a C++20 compiler, 20 CPU-minutes), where Node downloads it. The rest of the server is Node. `apps/relay` is a workspace package; `mediasoup`, `mediasoup-client` and `esbuild` are pinned in the catalog and mediasoup's install script is allowed in `pnpm-workspace.yaml`.
- **GStreamer turns packets into files; we wrote no depacketiser or muxer.** One recorder process holds a pipeline per track (threads, not processes), fed by mediasoup over local UDP so packets do not pass through Node. A 200-line Python program (GStreamer's own bindings) adds and removes pipelines.
- **Recordings are short fragmented-MP4 pieces, one object each, with Unix time inside**, put in the bucket by GStreamer's S3 sink, plus an index per track. Any range of any track can be read during the night.
- **A raw packet log (pcap) is kept as well**, uploaded every 2 seconds. The live recorder loses the first second or two of a track and several seconds if it dies; the log does not, and GStreamer converts it afterwards. It costs about a fifth of a core and doubles what is stored until it is deleted.
- **Browsers use mediasoup-client with our JSON calls; OBS uses WHIP with an SDP bridge of ours** (260 lines). No maintained bridge exists.
- **mediasoup must not estimate bandwidth on the copies it sends to the recorder** (`enableBwe: false`); left on, cameras were recorded at their smallest size and then not at all.

**Conditions before deciding to move over**

- GStreamer's S3 sinks (gst-plugins-rs 0.15.4) cannot make a request as shipped. The spike builds the plugin with two lines changed. We would carry that until upstream fixes it.
- Cost is extrapolated to a 2-vCPU server, not measured on one, and every measurement shared the machine with other jobs.
- Untried: real networks (no TURN; TCP fallback untested), Firefox and Safari, DigitalOcean Spaces or R2, anything longer than four minutes.
- The live recorder sometimes restarts a camera's file at a change of resolution. Repairing gaps from the packet log is designed, not built.
- This machine's Chromium cannot watch a publisher that declares H.264 High; OBS declares baseline while sending High, which was recorded but not watched in a browser.

**If adopted**, it replaces `apps/server/src/livekit/`, `apps/web/src/features/live/livekitRoom.ts` (the page's `LiveRoom` interface stays), the media half of `infra/`, and the raw-recording contract assembly reads (pieces instead of one file per track). The companion and its contract are unchanged. Roughly two to three months of work; the report lists it.

## D40. Building the relay out (decided alone while the user slept, 2026-12-02; to confirm)

The user asked, before going to sleep: "If the gstreamer and relay setup seems viable could you build that out?" I had said I would judge the spike (D38) on four things, each measured:

| Test | Result |
| --- | --- |
| OBS and browsers publish and watch through it | Yes: browsers with simulcast, ffmpeg and real OBS over WHIP, the companion unchanged |
| Recordings are correct, also under packet loss and when a publisher drops | Yes for the packet log (bit-identical to what was sent); the live pieces have known gaps |
| A relay or recorder crash loses seconds, not the night | Yes: 1.7 s of the packet log |
| It fits beside the site on the small server | Memory yes. CPU unmeasured on the real size: half to three-quarters of one desktop core for a five-person night with both recorders |

Three of four are met and the fourth is open, so I am building it, and not deploying it. Choices made alone:

- **The packet log is the record of a night.** It had no gaps in any test. When a night ends, each track's file is made from it, and assembly carries on from those files as it does today.
- **The live pieces are kept as well,** for reading a time range while the night is still going (per-game processing, D39's `MatchWatchable`). Their gaps do not matter for that.
- **Both recorders run,** which is the dearer row of the spike's table. If the real server cannot carry both, the live pieces are the one to drop.
- **The recorder is driven by GStreamer's own Python bindings** for now (200 lines). A Rust one is the alternative once the detector reads from GStreamer too.
- **LiveKit stays** in the repository and stays the default. The relay is a second way to run the room, chosen by a setting, until the user has seen it work and says to remove LiveKit.
- **Nothing is deployed.** The first run on the real server is also the measurement of whether it fits; that waits for the user.

## D41. The contract between the site, the relay and the room page (decided alone, 2026-12-02; to confirm)

Three pieces of D40 are built in parallel: the relay as a service, the API using it as a second backend, and the room page's mediasoup `LiveRoom`. Everything they share is in one file, `packages/core/src/relay.ts` (schemas, helpers, and comments that say who calls what), with tests in `packages/core/test/relay.test.ts`. `live.ts` gained the relay's join answer. This entry is the summary, the reasons, and the contract walked through eight stories. Where this and the file disagree, the file is right.

**Who is who.** The API owns rooms, people, permissions and sessions. The relay owns media: transports, producers, consumers, the WHIP bridge, both recorders, and making each track's file at the night's end. They share one secret, `RELAY_SECRET`. The relay lets in only what carries a token the API signed and opens only rooms the API opened; the API believes only callbacks the relay signed.

**The choices**

- **Joining.** `LiveJoin` is now a union: `LiveKitJoin` (`{url, token, room}`, with an optional `backend: "livekit"`; an answer without `backend` is LiveKit, so today's answers still parse) or `RelayJoin` (`{backend: "relay", version, url, token, room, expiresInSeconds}`). `url` is the relay's WebSocket (`wss://<relay>/v1/signal`), `token` a page token. The three shared fields mean the same thing, so `LiveRoom.connect(url, token)` takes either; `liveBackendOf(join)` picks the implementation.
- **Tokens.** `<claims as JSON in base64url>.<HMAC-SHA256 in base64url>`, signed over `smash-clips/relay/token/<claims>`, the same shape as the companion's codes (D29). Two kinds, told apart by a `kind` claim. A **page token** (`room`, `userId`, `name`, `publish`: which sources, `watch`, `exp`) lasts 120 seconds and is only needed to open the socket. A **WHIP token** (`room`, `userId` and `name` of the owner, `feedId`, `label`, `exp`) lasts 24 hours and is the companion's `streamKey`; `CompanionFeed` is unchanged. `signRelayToken` and `verifyRelayToken` use Web Crypto, so the core package still imports nothing from Node; they are therefore asynchronous. Verification is constant-time and reads no claim before the signature is checked.
- **Presence comes from the relay, over the page's one socket.** mediasoup has no participants, so someone must keep the list. The relay knows the instant a socket opens, a track starts or a connection dies, and the page already has a socket to it; going through the API would add a second socket and a callback's delay to every change. The names are still the API's: they come from the tokens.
- **Signalling is one WebSocket with JSON messages**: requests with an id, answers, and notifications. Fifteen requests (`join`, `ping`, `createTransport`, `connectTransport`, `restartIce`, `produce`, `pauseTrack`, `resumeTrack`, `closeTrack`, `consume`, `resumeConsumer`, `pauseConsumer`, `closeConsumer`, `setPreferredLayers`, `leave`) and seven notifications (`peerJoined`, `peerLeft`, `trackStarted`, `trackEnded`, `trackPaused`, `speaking`, `ended`). `join`'s answer carries the router's capabilities and a snapshot of the room; notifications keep it current.
- **A dropped socket is not a departure.** The relay keeps a peer for 15 seconds; a new socket takes it over with the `resume` key from the first `join`, and tracks and recordings carry on unbroken. After that the peer is dropped and the page reports `lost`.
- **A peer is a person's browser or one OBS feed.** Its id is the user's id, or `feed:<user id>:<feed id>`, so `isFeedIdentity` and `ownerOfIdentity` still work. A user is in a room once: a second join takes the first one's place (`elsewhere`).
- **Sources.** Four names, `camera`, `mic`, `game`, `game-audio`, plus an origin, `device`, `screen` or `obs`. `describeRelayTrack` gives a track its feed and label once, on the relay, and they travel with it. `liveKitTrackOf` turns a relay track into LiveKit's source and name, so `feedKindOf`, `feedLabelOf`, `feedOfTrack` and the page's `feeds.ts` give the same answers on both backends (a test holds them together). One additive change to `feedOfTrack`: for a feed identity that carries no label (the relay's `feed:<user id>:<feed id>`), a track named `game:<label>` takes its label from the name. A label in the identity still wins, so LiveKit's path is untouched.
- **A track's id is the mediasoup producer's id**, a random UUID, used directly as the feed's id and the recorded track's id. Nothing is derived by hashing as `feedIdFor` does for LiveKit.
- **Rooms are opened by the API** (`PUT /v1/rooms/<room>`), never by a token alone, and a room that is closing or finished cannot be opened again. The relay forgets its rooms when it restarts, so the API sends the `PUT` whenever it hands out a way in, and when the relay says it started.
- **Callbacks** go to `POST /api/webhooks/relay` with `X-Relay-Signature: t=<Unix ms>,v1=<HMAC>` over the direction, time, method, path and body. Five events: `relay-started`, `track-started`, `track-ended`, `room-emptied`, `room-closed`. Each has a deterministic id (`track:<id>:started`, `room:<room>:closed`, ...), and the API's idempotency keys are `relay:<event id>:<command>`. 2xx acknowledges; 400 and 422 drop; anything else, or silence, is retried (1 s doubling to 30 s) for as long as the relay lives. Order is not promised.
- **`room-closed` alone is enough to assemble a night.** It lists every track's file with the track's full facts and first and last frame times, and the same body is written to `raw/<room>/recorded.json`. A lost `track-started` therefore loses nothing, and asking for the close again re-sends it.
- **Commands** to the relay are signed the same way (direction `command`): `GET /v1/health`, `GET /v1/rooms`, `PUT` and `GET /v1/rooms/<room>`, `POST /v1/rooms/<room>/close`, `DELETE /v1/rooms/<room>/peers/<peer>`. All may be sent twice. Close answers 202 and finishes in the background, from the bucket's manifests, so it also works after a relay restart.
- **The API ends an abandoned night, not the relay.** `room-emptied` starts a 5 minute wait in the API (the time LiveKit's rooms had, D27); if the room is still empty it closes it.
- **Storage.** `raw/<room>/pcap/<run>/000001.pcap`, `raw/<room>/tracks/<track>.json`, `raw/<room>/files/<track>.mp4` (the per-track files assembly reads; Opus is `audio/mp4`), `raw/<room>/recorded.json`, and `live/<room>/<track>/<part>/00000.m4s` with `live/<room>/<track>/index.json`. All from `relayKeys`.
- **Time.** Every time in a message is Unix milliseconds on the relay's clock (`...AtMs`). A session's time zero is the `startedAtMs` of the first track the API hears of, and a track's offset is its first frame minus that, never below zero (`relayTrackOffsetSeconds`). The API's own clock is not mixed in.
- **Settings.** API: `LIVE_BACKEND` (`livekit` when unset, or `relay`), `RELAY_PUBLIC_URL`, `RELAY_INTERNAL_URL`, `RELAY_SECRET`. Relay: `RELAY_SECRET`, `RELAY_API_URL`, `RELAY_HTTP_PORT`, `RELAY_MEDIA_PORT`, `RELAY_LISTEN_IPS`, `RELAY_ANNOUNCED_ADDRESS`, `RELAY_S3_ENDPOINT`, `RELAY_S3_REGION`, `RELAY_S3_BUCKET`, `RELAY_S3_ACCESS_KEY`, `RELAY_S3_SECRET_KEY`.
- **Version.** `RELAY_PROTOCOL_VERSION = 1`, in the join answer, the socket's `join`, tokens, callbacks and health. Optional fields, new notifications and new callback events do not change it, and readers ignore what they do not know. Anything else adds one, and a side asked for a version it does not speak refuses.

**Differences from the spike**

- One WebSocket instead of eight HTTP calls, because the page has to be told things.
- Signed tokens instead of one shared `RELAY_TOKEN`.
- Rooms are opened by the API instead of by whoever names one.
- A source is one of four names with an origin, not a free string. The spike's page labelled a camera "<name>'s camera"; the label is now the owner's name, as on LiveKit.
- WHIP reads the room, owner and label from the token, not from `/whip/<room>?peer=&label=`. The path is `/v1/whip`.
- Packet-log pieces sit under the relay's run id, so a restart does not overwrite the earlier pieces (the spike numbered from 1 again).
- The track manifest gains `version`, `ended` and the track's facts as one object, and is rewritten every 30 seconds so a track cut off by a crash still has a recent last-packet time.
- The relay converts the packet log itself when a room closes and reports the files; `convert.ts` was a tool run by hand that loaded the whole log into memory.
- Callbacks, commands, presence, speaking, pausing, the resume key and the grace time are new. `/stats`, `/taps` and `/stand-in-viewers` stay test tools outside the contract.

**The eight stories**

1. *A person joins, publishes camera and microphone, and another watches.* Page A: `POST /api/live/join`. API: picks the night's room (the session being recorded, else a room the relay has open with no session, else a new id), `PUT /v1/rooms/<room>`, signs a page token, answers `RelayJoin`. Page A opens the socket: `join {version, token}` and gets capabilities, the `resume` key and the snapshot; `createTransport {send}`, `connectTransport`, `produce {video, camera, device}`, `produce {audio, mic, device}`. Relay to API: `track-started` twice; the API starts the session at the first one's `startedAtMs` and files two feeds. Page B joins the same way; A is told `peerJoined`. B's snapshot lists A's tracks; for each, `createTransport {recv}` (once), `consume`, `connectTransport`, `resumeConsumer`. `speaking` arrives as A talks.
2. *Someone adds a capture card.* `produce {video, game, device, label: "Switch"}`. Others get `trackStarted` with feed and label "Switch"; the API gets `track-started`. A page that wants it sends `consume` and `resumeConsumer`, and `closeConsumer` when it looks away.
3. *Someone goes live with OBS.* Page: `POST /api/live/obs-feeds`, and opens the link. Companion: `POST /api/companion/feeds {code}`. API: `PUT` the room, draws a feed id, signs a WHIP token, answers `CompanionFeed` with `whipUrl = <RELAY_PUBLIC_URL>/v1/whip` and `streamKey` = the token. OBS: `POST /v1/whip` with the bearer, and gets 201. Relay: pages get `peerJoined` (a feed peer, `feed:<user>:<feed id>`, the owner's name) and `trackStarted` for `game` and `game-audio`; the API gets `track-started` twice. When the person stops: companion `DELETE /api/companion/feed`, API `DELETE /v1/rooms/<room>/peers/<peer>`, pages get `peerLeft`, API gets `track-ended` (`removed`), and that feed id is refused from then on.
4. *A person reloads the page.* The old socket closes without `leave`; the relay keeps the peer. The new page has no resume key, so: `POST /api/live/join` (the `PUT` changes nothing), then `join {token}`. The same user is already there, so the relay drops the old peer first: others get `peerLeft` then `peerJoined`; the API gets `track-ended` (`replaced`) for the old tracks and `track-started` for the new. One person, two recorded tracks per source, as D26 has it today.
5. *An admin stops the night.* `POST /api/live/end`. API: ends the session, then `POST /v1/rooms/<room>/close` (202). Relay: every page gets `ended {closed}` and its socket is closed; feeds are cut off and OBS's retries get 404; `track-ended` (`room-closed`) for each track; the packet log is flushed; each manifest becomes `raw/<room>/files/<track>.mp4`; `recorded.json` is written; `room-closed` is sent. API: records each file as a track and starts assembly. If `room-closed` has not come after a minute the API sends the close again. The companion's status poll answers `ended` from the session, as now.
6. *The relay restarts mid-night.* All media stops. The new relay sends `relay-started`; the API opens the rooms of nights being recorded again and treats their earlier tracks as ended. Each page's socket is gone; it tries `join {resume}` on a new one, is refused (`unauthorized`), and reports `lost`; rejoining is story 1 into the same room and session. OBS reconnects with the key it has: 404 until the room is open again (within a second or so of `relay-started`; the companion's status poll also opens it), then 201. The packet log lost up to 2 seconds; its later pieces sit under the new run id. At the close the relay converts every manifest in the bucket, both runs' tracks.
7. *The API restarts mid-night.* Nobody in the room notices: media and signalling do not pass through it. Nobody new can join until it is back. The relay's callbacks get no answer and are sent again until one comes. On start the API asks for the room of each night being recorded (`PUT`), compares it with what it has, and starts the empty-room wait if nobody is there.
8. *Everyone leaves without stopping.* The last peer goes (a closed tab counts after the 15 seconds). Relay: `track-ended` for each, then `room-emptied`. API: waits 5 minutes, `GET /v1/rooms/<room>`; if there are still no peers (or the relay no longer has the room) it ends the session and closes the room, and story 5 runs from there. If someone came back, nothing happens. A room nobody ever published in closes the same way, with an empty `room-closed` and no session.

**`LiveRoom`, member by member.** Every member can be built from the contract: `connect` is `join`; `disconnect` is `leave`; `setCamera`, `setMicrophone`, `publishCaptureCard` and `shareScreen` are `produce`, with `pauseTrack` and `resumeTrack` for off and on (switching device replaces the browser's track and needs no message); `stopFeed` is `closeTrack`; `setSubscribed` is `consume` with `resumeConsumer`, or `closeConsumer`; `people`, `speaking`, `muted` come from the snapshot and notifications; all five `EndReason`s are reachable; `wanted`, `ready`, `setVolume`, `startAudio`, `audioBlocked` and `attach` are the page's own. Two settings cannot be honoured: `videoCodec: "vp8"` and `backupCodec`, because the relay's router is H.264 only (the page asks for neither today).

**What the contract does not cover**

- A capture card's sound. `game-audio` from a `device` is refused; `LiveRoom` has no way to publish it either (D27's gap stands).
- `LiveKitShape.activeRecordings` has no twin. The API waits for `room-closed` instead of counting recordings.
- Guests. The token can say "watch only" (`publish: []`), but who gets such a token is the API's business and is not decided.
- TURN. Nothing here hands the page relay servers; `createTransport` returns the relay's own UDP and TCP candidates only.

**Open**

- The 409 on `PUT` for a finished room costs the relay one look in the bucket for `recorded.json` per unknown room.
- A removed feed's id is remembered in the relay's memory. After a relay restart its stream key would work again until the night ends.
- Callbacks waiting for an API that is down are lost if the relay also dies. The room's state and `room-closed` cover every fact, but only when the API asks.
- `raw/<session>/` now also holds the packet log, manifests and `recorded.json`. The assembly step that counts "recordings the log never heard of" under that prefix (D27) must count only `raw/<session>/files/` on the relay path.
- Deleting a session's media must delete `live/<session>/` as well as `raw/<session>/`.
- Whether the packet log is deleted once a night is assembled, and when, is not decided.
- DESIGN.md still describes LiveKit and two servers; D38, D40 and this entry are the record until the user confirms the move.

## D44. The room page on the relay (decided alone, 2026-12-02; to confirm)

The room page has a second `LiveRoom`, built on the contract of D41 with mediasoup-client. LiveKit's is unchanged and stays the default. Code: `apps/web/src/features/live/relay/` and `backend.ts`. Nothing here was run against the real relay or the real API, which were being built at the same time; "Not checked" below says what that leaves open.

**How the backend is chosen.** The API decides (`LIVE_BACKEND`) and the page finds out from the answer to `POST /api/live/join`: `liveBackendOf(join)` is `relay` or, for anything else, LiveKit. `LiveView` hands the answer to `createRoom`, and `backend.ts` loads that backend's code with a dynamic import. So a page in a LiveKit room never downloads mediasoup-client and a page in a relay room never downloads livekit-client. The main bundle went from 1,242 kB (364 kB gzipped) to 693 kB (219 kB), with 551 kB (145 kB) more for LiveKit or 247 kB (46 kB) more for the relay, loaded when Join is pressed. The device list and the pre-join preview run before the backend is known, so they moved to `browserMedia.ts` and use the browser alone; the preview used to be opened through livekit-client.

**The parts.** Each can be tested without the others.

- `signal.ts` owns the socket: request ids, answers decoded with the contract's schemas, timeouts, pings, the resume key. It knows nothing of WebRTC.
- `roomState.ts` is a function from the room and one change to the next room, and from the room to the page's `RoomPerson` list. Tracks go through `liveKitTrackOf`, so `feeds.ts` did not change.
- `media.ts` is what the room needs of the browser, as interfaces: mediasoup-client's `Device` and transports, the devices, playing sound, showing pictures. `browser.ts` has the real ones and is the only file that imports mediasoup-client.
- `relayRoom.ts` joins them up and has every decision.

**Choices**

- **A webcam goes up in two sizes; game feeds in one.** The full picture at the page's own settings (1280x720, 1.7 Mbit/s) and a quarter-size copy at 200 kbit/s, as in the spike (D38). `VideoPublishSettings.simulcast` is `false` for every kind of video, because LiveKit records what the browser sends as one file; on the relay that field is not read, and the webcam's two sizes are the relay room's own rule (`layers.ts`). `videoCodec` and `backupCodec` are not read either: the router is H.264 only. `degradationPreference` is applied to the sender, and Chromium 158 keeps it for a simulcast sender.
- **A viewer gets the small copy of a webcam until it is drawn large.** A consumer of a webcam is set to layer 0 before it is resumed, so the full copy never flows for a tile. `attach` watches how wide the element is drawn and asks for layer 1 above 384 device pixels (the small copy stretched by a fifth), and for layer 0 again below. `RelayTrack` does not say how many sizes a track has or how large they are, so this rests on the page's own convention; the contract ignores `setPreferredLayers` for a track sent in one size, so a wrong guess costs nothing.
- **Camera off lets the device go; microphone mute keeps it.** Both are `pauseTrack`. A camera's track is also replaced with nothing and stopped, which turns its light off, and opened again on the way back; a microphone stays open so that unmuting is instant. LiveKit's room behaves the same way.
- **Switching device tells the relay nothing.** The published track carries on from the new device (`replaceTrack`), as D41 expects.
- **A device that ends by itself** (unplugged, or the browser's "Stop sharing") pauses a camera or microphone and closes a game feed.
- **Sound is sent continuously** (no DTX), as in the spike, so recordings have no holes. A voice is one channel; a screen share's sound is two.
- **`setVolume`** maps `voice` to a peer's `mic` tracks and `game` to its `game-audio` tracks. A feed from OBS has its own peer id and its sound is `game-audio`, so the special case LiveKit needed (D29) is gone.
- **Requests made while the socket is being replaced wait for the new one.** A request that was in flight when the socket dropped fails with `dropped`, because it may or may not have been carried out; nothing is sent twice.
- **The page tries to resume for 20 seconds, not 15.** The relay starts its grace time when it notices the drop, which may be later than the page does. Once the peer is gone the relay says so and the page stops at once. A resume refused with `no-room` is reported as `closed` (the night was stopped while the socket was away); with `unauthorized` or `expired` as `lost`.
- **A socket silent for three pings is treated as dropped,** as the contract says, even if the browser has not noticed.
- **Media that stops** (`failed`, or `disconnected` for three seconds) gets an ICE restart every five seconds, and the page shows "Reconnecting". After 20 seconds without media the room is `lost`, and the page sends `leave` so the relay does not go on holding a place nobody can use.
- **Closing the page sends `leave`** from `pagehide`, without waiting for the answer. Without it the relay cannot tell a closed tab from a dropped socket.
- **Receiving a track that fails** is tried twice more, a second apart, unless the relay's answer says it never will (`forbidden`, `invalid`, `not-found`). The track then stays asked for and not ready, which the page shows as "Getting the feed…".
- **What the token forbids is refused in the page** before a device is opened.
- **A protocol version the page was not built for shows a message asking for a reload.** D41 has the page reload itself; a message cannot loop.

**Tests**

- `relaySignal.test.ts` (59): the protocol client against a socket in the test's hands and a fake clock. Every request shape checked with the contract's own schema, every error code, every notification, messages that are malformed, unknown or out of order, pings, a dropped socket with resume, the retries and their limit, replacement by a second tab, leaving.
- `relayRoomState.test.ts` (24): the reducer, and `feeds.ts` reading its output.
- `relayRoom.test.ts` (54): the real room against `test/support/fakeRelay.ts`, a real WebSocket server that speaks the contract with the contract's own token and schema functions, and a browser with no media.
- `liveRelayPage.test.tsx` (9): the real page on the real relay room against the same fake relay.
- `livePage.test.tsx`: the page against the fake room, as before, plus the choice of backend.
- `apps/web/e2e/relay-media.mjs`: real media. Real Chromium tabs with fake cameras, the page's real mediasoup-client code, and a real mediasoup router behind `e2e/support/mediaRelay.mjs`, which is a test tool that speaks the page's side of the contract and is not the relay. It was run and passed: H.264 in two sizes arriving at the router, a 180-pixel tile decoding 320x180 and a 900-pixel one 1280x720, speaking, camera off and on as the same track, a capture card received only while watched, a screen share with sound, media uninterrupted across a dropped socket, a second tab, the end of the night.

**The walkthroughs** (`live.mjs`, `live-two.mjs`, `obs-feed.mjs`) drive the page and the API and assumed nothing about LiveKit, so they need no change to run on the relay. They gained `--backend relay|livekit`, which fails the run unless the join answer and the socket the page opened say that backend (`e2e/support/backend.mjs`). That check itself has not run against a site.

**Not checked until the real relay and API are joined up**

- Everything through the real relay and the real `POST /api/live/join`: the fake relay and the media tool were both written from the contract by the same hand as the page, so a misreading of the contract would be in all three.
- ICE restart with real media. The logic is tested with a fake transport only.
- Switching camera or microphone with real devices (Chromium's fake has one of each).
- A feed from OBS on the page with real media. D38 found that this machine's Chromium cannot decode a publisher that declares H.264 High.
- The grace time and the 20 seconds on a real network, and anything behind a NAT: there is no TURN (D41).
- Firefox and Safari. `degradationPreference` and simulcast H.264 were only seen working in Chromium.
- Whether the recorder takes the webcam's full-size copy when the page sends two.
- The `--backend` check in the walkthroughs.

**For the contract (not changed here)**

- A resume for a peer whose room was closed should answer `no-room`, so the page can say the night is over. If it answers `unauthorized` the page says the connection was lost, and the person finds out from the lobby.
- The snapshot must include the asking peer, as the contract says: the page takes its own name and, after a resume, its own tracks from there.
- "Closing the tab is not losing the socket" only holds because the page sends `leave` on `pagehide`. A browser that is killed still looks like a drop.
- `RelayTrack` could say how many sizes a track is sent in. Nothing needs it today.

## D43. The site's API on the relay (decided alone, 2026-12-02; to confirm)

The API can now run the live room on the relay as a second backend beside LiveKit, to the contract of D41 (`packages/core/src/relay.ts`, which this work did not change). `LIVE_BACKEND` chooses; unset is LiveKit, and LiveKit's path does what it did, call for call: every test from before passes unchanged. The real relay and the room page's relay client did not exist while this was built, so everything here is tested against a fake relay in the test suite. Nothing is deployed.

**The seam**

One service, `LiveRoom` (`apps/server/src/services/LiveRoom.ts`), between the room's handlers and the media server. The handlers (`http/live.ts`, `http/companion.ts`) keep every rule and are written once: who may join, that the night's room is the session's id, the server's clock for markers and matches, admin-only stop, a code that a 503 does not use up. `LiveRoom` is only what differs: whether the media server is there, the room for tonight, the answer that lets a person in, where OBS sends a feed and how the feed is stopped, whether a feed's night is still on, and closing the room. Two implementations: `livekit/liveRoom.ts`, which is the code that used to be in the handlers, and `relay/liveRoom.ts`.

Two thin paths were the alternative. They were not cleaner: the two backends differ in ten lines per endpoint and share fifty, and the rules would have been written twice.

Three things sit outside the seam because they are not shared at all:

- **Webhooks.** LiveKit's route and `commandsFor` are untouched. The relay has its own route and its own decision (`relay/callbacks.ts`, `commandsForCallback`): the two speak of different facts (an egress per track against one report per room).
- **Assembly's "is anything still being recorded".** One option, `recorder`, on the assembly workflow.
- **Wiring.** `serveSite` and `services(config)` are LiveKit's as before. `serveRelaySite` and `relayServices(config)` are the relay's, and `main.ts` picks by `config.liveBackend`. With the relay chosen, the `LiveKit` service is still there, unconfigured, so its webhook route lets nothing through and nothing else had to change shape.

**Choices, each one mine**

- **The room for tonight** (`relayRoomToJoin`): the session being recorded, whether or not the relay still has its room; else a room the relay has open with no session; else a new id. Then `PUT`, always. A 409 there is answered 503.
- **Tokens.** A page token carries the user's id and name, every source and `watch: true`: who gets less (guests) is still undecided, as D41 says. Names are cut to the contract's 200 characters and an empty one becomes "Someone".
- **The feed id.** The API draws a random UUID when the companion trades its code in. It goes into the WHIP token (`streamKey`) and into the companion's feed token, whose claims are now `{room, userId}` plus exactly one of `ingressId` (LiveKit) or `feedId` (relay). `CompanionFeed` is unchanged, and feed tokens handed out before still read. Stopping a feed is `DELETE …/peers/feed:<user>:<feed id>`. A code traded in twice (after a 503) draws a second feed id; the first was never given to anyone.
- **The companion's status poll** opens the room (`PUT`) while the night is on, as the contract asks. Without a session, an open room is `live` and a 409 is `ended`. With a session being recorded the session decides, and a relay that does not answer for a moment does not end the feed.
- **A session's time zero** is the `startedAtMs` of the first track the API hears of, on the relay's clock. A recorded track's `startedAt` and `endedAt` are its first and last frame. Assembly's existing `offsetOf` gives the same number as `relayTrackOffsetSeconds`, and a test holds the two together. Markers and matches are still placed with the API's clock against that zero, so they are off by whatever the two clocks differ by (the same machine in the plan; NTP otherwise).
- **`track-ended` changes nothing.** The log has no event for a feed that stopped, and adding one is a change to `packages/core`. It is acknowledged.
- **`room-closed` alone makes a night.** With no session it starts one at its earliest track, publishes every feed (under each track's own `track-started` key, so the two tellings of a feed are one command), records every file with its kind, label and owner said outright, ends the session at `closedAtMs` and starts assembly. A file outside `raw/<room>/files/` is not recorded.
- **How the API knows `room-closed` arrived** (`roomClosedReported`). The log has no event for the report, and a night that recorded nothing leaves no event at all. So it is read from what the report leaves: `recorded.json` exists, and every key under `raw/<room>/files/` is a recorded track of an ended session. Until then the close is asked for again and assembly waits.
- **The waits are workflows** (`relay/RoomWorkflows.ts`), as D39 asks. `RelayEmptyRoom`, one run per room and moment: a durable five-minute timer, `GET` the room, and if nobody is there (or the relay no longer has it) end the session and start the close. If the relay cannot be asked the run ends as `unknown`: the relay's next start looks at every room again. `RelayRoomClose`, one run per room: look for the report, ask for the close if it is not there, wait a minute, again; parked for a person after 240 asks. It is started by the admin's stop and by the empty-room run, and by a trigger on `SessionEnded` (from the end of the log), which is what makes it certain. The admin's stop therefore answers at once and never fails on the relay being away. The two are listed apart from the first three workflows (`relayWorkflows` in `workflows/installed.ts`) because only a server on the relay registers them; the admin's list knows all five either way.
- **Reconciliation** (`relay/reconcile.ts`, `afterLookingAtRelay`) runs in the background when the API starts and inside the `relay-started` callback. Every night being recorded has its room opened again; an empty one starts the empty-room wait; one the relay refuses (409) or shows as closing starts the close. The relay's other rooms are looked at too: an ended night's room is closed, an empty room nobody published in waits. If the relay cannot be asked during `relay-started`, the callback is answered 503 and comes again.
- **Callback statuses.** 401 before anything is parsed. 400 for a body that is not JSON or names another protocol version; 422 for a known event in the wrong shape; both logged as errors. 200 for an event the API does not know, a duplicate, and a room it has no session for. 500 when our storage fails and 503 when reconciliation could not reach the relay, both of which the relay retries.
- **Assembly on the relay.** The look step lists only `recorded.json` and `raw/<session>/files/`; the packet log and the manifests are never counted. LiveKit's rule "files the log never heard of park the run" becomes "wait, the close is being asked for again", bounded by the same 2000 looks. A night that recorded nothing is deleted as before, and its `raw/` and `live/` folders with it.
- **Deleting a session** also deletes `raw/<id>/` and `live/<id>/` when its files are the relay's, or when the relay is the backend and the session is not assembled yet. A session LiveKit recorded keeps its raw files, as it always has.
- **A match during the night** (`MATCH_WORKFLOW=on`, relay only). `source/<n>` has a second answer, `Live`: the session is still being recorded and the live pieces cover the match (`liveSourceFor`: the first game picture with any of the range, and every sound; a track is done when its pieces reach the range's end or it has stood still for 30 seconds). A new step, `encode-live`, cuts the range into `sessions/<session>/matches/<match>.mp4`: pieces joined per part, timestamps moved to near zero, re-encoded to the frame, a gap between parts black, sounds mixed at their own times. It runs once; the run then waits for the assembled session and makes its clips as before. The helpers are `relay/livePieces.ts` (plain) and `relay/liveCut.ts`.
- **Epoch-sized timestamps.** ffprobe reports a fragmented MP4 that carries Unix time as lasting until its end timestamp (56 years). `readProbe` now takes the start time off when the start is Unix-sized.

**What the relay's files were assumed to be.** `relay.ts` says "H.264 or Opus in fragmented MP4" and nothing about the timestamps inside `raw/<room>/files/<track>.mp4`. Tests generate both shapes (starting at zero, and carrying Unix time, with no `mfra`) with ffmpeg 9.1 and run measuring, both previews and the clipper on each: all pass, picture and sound together, once the length is read correctly. The spike's mis-cut was not reproduced with `-ss` before `-i` on single-track files; it was seen with joined pieces under `-copyts`, which the live cut avoids by moving timestamps first. Assumed and not checked against a real file: one track per file, 64-bit or 32-bit `tfdt`, sizes that fit 32-bit box headers, B-frame-free H.264, and that ffmpeg can find a night-long fragmented file's length and seek in it over HTTP without an index.

**The fake relay** (`apps/server/src/testing/fakeRelay.ts`) is an HTTP server with the contract's command endpoints, signature check and statuses; rooms, peers and tracks changed by methods that stand for the page and OBS and check the API's tokens with `verifyRelayToken`; signed callbacks with the contract's ids; and the storage layout (manifests, files, `recorded.json`). It has no socket, signalling, WHIP or media, does not retry callbacks on the contract's schedule (tests send again themselves), and its files are placeholder bytes.

**Tested** (`relayDecisions`, `relayNight`, `relayMedia`, `relayMatchLive`, `relayWiring` under `apps/server/test`): every decision as a plain function; D41's eight stories over real HTTP on Postgres with the real workflows; callbacks twice, backwards, unsigned, signed for the other direction, stale, malformed, unknown, and for rooms that are not ours; `room-closed` before `track-ended`; a relay that dies while making files; a relay that is away or has another secret; a night that recorded nothing; the real wiring from settings.

The test Postgres container now starts with `max_connections=400`: with these files added, every file's servers running at once went past the default hundred.

**Not tested until the real relay and page exist**

- Anything against the real relay: its answers, its callback retries, its files, its clock, its `recorded.json`.
- The room page joining with a `RelayJoin`, and OBS or the companion against a relay `whipUrl`.
- A real night's files through assembly and the clipper, over signed links rather than local paths; a night-long file.
- The live cut on GStreamer's pieces, including a change of resolution inside a track.
- Any of it deployed: the stack does not set these settings.

**Known gaps**

- A match cut from live pieces is a file in the bucket and nothing more. No event says it exists, so the site cannot show it. That needs an event in `packages/core`.
- Deleting a session while it is being recorded leaves its room open on the relay, and the next join is sent back into it, where nothing can be recorded. LiveKit has the same hole.
- Switch backends between nights. A night that ended under LiveKit and is still waiting for its recordings when the API restarts on the relay waits for a report that will not come, and is parked after its 2000 looks.
- The API's memory of nothing: a feed removed before a relay restart can stream again (D41's open point stands).
- `GET /v1/health` is unsigned, so `available` is true for a relay with another secret; joining then answers 503 and the log says why.

## D42. The relay as a service (decided alone, 2026-12-02; to confirm)

The spike in `apps/relay` (D38) is now the relay service, built to the contract (D41, `packages/core/src/relay.ts`), which it did not change. Nothing is deployed. How to run it and its tests: `apps/relay/README.md`. The spike's code and measurements are at commit `26edced` and in `docs/spikes/mediasoup-relay.md`.

**What was built**

- **Signalling** on one WebSocket (`/v1/signal`): all fifteen requests, seven notifications and nine error codes; page tokens checked with `verifyRelayToken`; what may be published and whether one may watch, from the token; presence, tracks, speaking (mediasoup's audio-level observer on microphones), pausing, preferred layers, ICE restart; one peer per user, a second join taking the first one's place; the resume key and the 15 second grace time; a socket silent for three pings treated as dropped.
- **WHIP** (`/v1/whip`) for OBS and ffmpeg with WHIP tokens, the spike's SDP bridge unchanged: 201, 400, 401, 403 for a removed feed, 404 for a room that is not open; a second POST with the same key replaces the first.
- **Rooms** opened only by the API's signed `PUT`; the signed commands; signed callbacks sent until acknowledged, with the contract's ids, waits and reading of the answer.
- **Both recordings** as D40 decided: the packet log under `raw/<room>/pcap/<run>/`, and live pieces with an index under `live/<room>/<track>/`. One recorder process for all tracks, restarted when it dies; health says `restarting` meanwhile.
- **Closing a night**: every manifest in the bucket, whichever run wrote it, becomes `raw/<room>/files/<track>.mp4`; `recorded.json` is written and `room-closed` sent. Safe to ask for twice, and after a relay that died part-way.
- **An image** (`apps/relay/Dockerfile`, 573 MB) and `apps/relay/scripts/dev.sh` to run it locally.

**Choices**

- **Live pieces go to the bucket through Node, not through GStreamer's S3 sink.** The recorder writes each piece to a spool directory (`multifilesink`), reports the file when it is closed, and the relay uploads and deletes it. The S3 sink needed a patched build of gst-plugins-rs ("No HTTP client was available"), which we would have carried; this way there is one S3 client (the one the packet log already uses, signed by hand, path-style, so MinIO, Spaces and R2 are alike), no patch, and storage that hangs cannot stall a pipeline. Cost: a piece is uploaded when the next one begins, so a range is readable about two seconds later than in the spike.
- **Debian 13, not Arch.** The image is `node:26.14.0-trixie-slim` like the other services. Debian's GStreamer is 1.26.2 (the spike used 1.28.9) and every element works on it. Debian does not package GStreamer's Rust plugins, so `isofmp4mux` is built in the image from gst-plugins-rs 0.15.4, unpatched. Pins: base images by digest; Debian packages by a dated snapshot (`snapshot.debian.org`, 2026-12-01); the Rust crates by a `Cargo.lock` of our own in `apps/relay/docker/` (the tag's own is stale and fails `--locked`); npm by the lockfile. Debian's plugin packages would bring Mesa and LLVM along, so the eight plugin files used are copied out of them and only the libraries they link to are installed.
- **GStreamer never sees RTP header extensions.** In a real run the recorder aborted (an assertion in 1.26's `rtpbasedepayload` header-extension cache) and every track lost five seconds of live pieces. The live copy is now consumed without header extensions and the converter cuts them out of each packet before GStreamer reads it. The packet log keeps them. Not seen again since, but the trigger was not found, so this is a remedy that worked, not an explanation.
- **The converter streams.** One pass over a run's pieces, in order; each track's packets are put in sending order within a two-second window, placed on the relay's clock, and written as a pcap stream into a `gst-launch-1.0` of the track's own, whose output is uploaded in parts while it is produced. Memory is one piece, the windows and two parts per track being converted, whatever the night's length; nothing touches the disk. A track's process lives from its first packet until ten seconds after its last, so no more run at once than tracks were live at once.
- **A track's place in time.** The sender's RTP clock is anchored on the relay's clock from the track's first five seconds (the least delayed packets), and frames keep the sender's spacing from there. When the two clocks disagree by more than five seconds for 25 packets in a row (a sender that froze its clock while paused, or restarted), the track is anchored again at that packet's arrival and the timestamps written out move by the same amount, so the file has the gap and time never runs backwards. A browser's paused camera needs none of this: its timestamps already contain the pause. The spike anchored on the whole track, which a streaming converter cannot do.
- **The files can be seeked over HTTP** (asked for by the API's side). GStreamer's fragmented MP4 has no index, and ffmpeg then makes a request per fragment (and by default ignores a trailing `mfra`). The relay puts a `sidx` box in front of the first fragment: it watches the muxer's output go by, notes each fragment's place, time and length, holds the file's first part back and uploads it last with the index in. Files start at timestamp zero; `firstFrameAtMs` is the first frame's real time.
- **`firstFrameAtMs` is the first frame in the file**, which is the first packet's time unless the first frames could not be decoded; `lastFrameAtMs` is the last packet's.
- **A resume key of a closed room answers `no-room`**, not `unauthorized` (asked for by the page's side: "the night is over" against "connection lost"). Closed rooms' keys are remembered for six hours.
- **`leave` then an immediate close of the socket is a leave.** A socket's close is handled after the requests it sent, so a page that says goodbye on `pagehide` without waiting is not given the grace time.
- **`GET /v1/health` also carries `nowMs`**, the relay's clock (asked for by the API's side; an added optional field, no version change).
- **A media transport that dies does not end the peer.** A page's transport whose ICE disconnects is kept for the grace time so that `restartIce` can save it, then closed; its tracks end with reason `lost` and the peer stays while its socket lives. A WHIP feed is dropped at once (OBS posts again).
- **A simulcast camera is recorded at its full-size layer** by both recorders. The packet log starts with the track and so opens with the few frames of the small layer that arrive before the full one; the live pieces start later and have none.
- **Keyframes.** Asked for at the start of each live part, after a packet that never came, every second on a game feed's live copy and every two on a camera's.
- **The packet log's uploads are retried** for as long as less than 256 MB of pieces are waiting; beyond that the oldest piece is given up and counted. The spike gave up after three tries.
- **SIGTERM** stops the tracks, writes every manifest as ended, lets the recorder finish its pieces and flushes the packet log. It does not close rooms: the API does, and the next run makes the files.
- **`ws` 8.23.1** is the one new dependency (Node has no WebSocket server). The relay is plain TypeScript with Effect's Schema from the contract; it is not an Effect program.

**What differs from the spike**, beyond D41's list: the S3 sink and its patch are gone; the tools image (Arch, 2.85 GB) is gone; `convert.ts` and `liveFiles.ts` as tools run by hand are gone (reading a range of live pieces is `livePiecesInRange` in the contract); the Rust benchmark, the bad-network forwarder, the detector stand-in, `/taps` and `/stand-in-viewers` are removed (they are in the history at `26edced`). `GET /v1/debug/stats` exists only with `RELAY_DEBUG=1` and is signed.

**Real runs** (scripts in `apps/relay/scripts`, all on this machine against the image, a stand-in API that verifies every callback, headless Chromium on a test page of the relay's own, ffmpeg over WHIP, a local MinIO):

- *The whole story.* `PUT` to `room-closed` with two people, a watch-only person, three WHIP feeds and a capture card: 11 tracks, 11 files, no decode error, each starting at zero. The game feed (30 s, 1080p60, 7 Mbit/s): 1800 of 1800 frames identical to what was sent; 1500 of the 1501 Opus packets identical (one never arrived; sound has no retransmission). One instant published on two connections lands within 6.5 ms across four files. `room-closed` came 0.7 s after the close; a second close sent it again from `recorded.json`.
- *A dropped socket* resumed within the grace time kept its tracks and nobody was told; beyond it the peer was dropped 16 s after the drop and the key refused. A reload's `leave` ended the tracks at once.
- *A second join* got the first one `elsewhere`; *a removed feed* was refused with 403 and ffmpeg gave up.
- *The recorder killed* (SIGKILL): health said `restarting` for under half a second, every track resumed as part 2 with a hole of 2.7 to 4.1 s in its live pieces, and the packet log had every frame.
- *The relay killed* mid-night and started again: `relay-started`, the room opened again by `PUT`, and the close made eight files from both runs; the first run's end 1.4 s before the kill, the gap in the night 6.6 s.
- *SIGTERM*: exit in 141 ms with every packet the manifest counts in the bucket.
- *The API down* for ten seconds: three callbacks waited and arrived within 6.1 s of its return, each once.
- *A four-minute file* (211 MB, converted in 3 s): `ffmpeg -ss 220 -t 5 -c copy` over HTTP made 3 requests and fetched about 10 MB.
- *A real OBS* through the companion's unchanged Docker test: all 17 of its checks passed; 1826 frames at 1920x1080 with a keyframe every 1.000 s; and this machine's Chromium watched it (478 frames decoded), which the spike had not tried.

**Cost of a five-person night**, measured as the spike did (five headless Chromium each sending a 720p camera in two layers and a microphone and watching everyone and one game feed; two 1080p60 game feeds by ffmpeg; 60 s at steady state; an i9-10850K whose other threads were busy with those browsers, load average 8): Node 30.4% of one core and 267 MB, the worker 21.9% and 38 MB, the recorder 15.9% and 104 MB in 72 threads: **68% of one core and 409 MB**, for 14 tracks, 50 browser consumers and 3374 packets a second (23.9 Mbit/s) into the log. The spike measured 77.5% the same way. Node's share now includes uploading the live pieces. While a room was being closed the relay's memory rose to 560 MB for two seconds (14 files, 214 MB). Still not measured on a 2-vCPU server.

**A camera's two layers.** With the page's caps (200 kbit/s and 1.7 Mbit/s) mediasoup received 140 to 190 kbit/s on the small layer and 1.5 to 1.8 Mbit/s on the full one in the first twelve seconds, and 1.69 Mbit/s later; the packet log took 1.77 Mbit/s for that track. Under five browsers' load Chromium sent the full layer at 640 wide; alone, at 1280.

**Untested or open**

- A real network: no TURN, TCP fallback, NAT; Firefox and Safari; DigitalOcean Spaces or R2 as the bucket; the real server's CPU.
- Anything longer than four minutes. The converter's memory does not grow with length by design, and that design was run on four minutes only.
- `index.json` is rewritten whole every two seconds, as the contract says. After three hours it lists 5400 pieces (about 650 KB) per track, so a dozen tracks upload some 4 MB a second of index. It should become a file per part, or be appended to; that is a change to the contract.
- The recorder's abort on header extensions: avoided, not explained. A recorder that dies for another reason costs each track 3 to 5 seconds of live pieces, never the packet log.
- A track is anchored on its first five seconds. A sender that bursts at its start pulls the whole track early by the burst, as in the spike.
- Conversions abandoned by a relay that died leave unfinished multipart uploads in the bucket. A lifecycle rule should remove them.
- A removed feed's id, a closed room's resume keys and waiting callbacks live in memory and are lost with the process (D41 says what covers for them).
- The relay does not limit how many rooms, peers or tracks it takes.
- A capture card and pausing were exercised through the test page; a real screen share was not.

## D45. The relay, the API and the room page joined up (decided alone, 2026-12-02; to confirm)

The three pieces of D42, D43 and D44 were built against stand-ins of each other. Here they were run together for the first time, on one machine: the relay from its image (`scripts/dev-services.sh relay` now starts it with the API's secret, address and bucket), the API with `LIVE_BACKEND=relay`, the site, real Chromium, ffmpeg and a real OBS. **A whole night works end to end on the relay**: join, cameras and microphones, capture card, screen share, OBS through the companion, markers and matches, stop, files, assembly, playback, clips. Nothing is deployed, and LiveKit is untouched and still the default.

Most of it fitted at the first try: all four walkthroughs' pages, tokens, signalling, presence, callbacks, the close and assembly needed no change. What did not fit is below, with what was done about each.

**What was wrong, and the fix**

1. *ffmpeg's WHIP output was refused* (`obs-feed.mjs`, 400 from `POST /v1/whip`). It declares x264's baseline as plain baseline (`42001f`); the router knew constrained baseline, main and high. The router has a fourth H.264 profile. OBS, which declares constrained baseline, was never affected. Test: `relay.test.ts`, a real mediasoup worker taking ffmpeg's offer at five profiles.
2. *Every camera was recorded as 320x180.* A camera goes up in two sizes; the small one reaches the relay first, and the packet log took the track from its first packet, so each camera's file opened with a second of 320x180 before the 1280x720. The site reads a track's size from the file's header. The packet log now waits for the full size (mediasoup says when its copy has switched; four seconds at most, then it takes what there is and asks for a keyframe). A camera's file therefore begins about a second and a half after the camera was published. Tests: `FullSizeGate` in `room.test.ts`; the story `night` checks the file's header.
3. *A pause folded a track's file onto its start.* The converter's jitter buffer (`mode=none`) starts a track's time over when the RTP timestamps jump, and a browser's timestamps jump by the length of every mute, every camera off and on, every stall. Seen on a night of 39 s with a 25 s stall: files of 7 s, the second half written over the first. It is `mode=synced` now, which takes the time after a jump from the pcap stream, where the `Retimer` put it. This would have broken the sync of every night in which anyone muted. Tests: the new story `pause` (30 s mute and camera off: the file is as long as the track, with one gap of 30 s, time never backwards); the pipeline's text in `convert.test.ts`.
4. *One lost packet could wreck the rest of a track's file.* Found by the first night of half an hour. GStreamer's jitter buffer answers a missing sequence number by holding everything after it until the missing packet's time has come on the wall clock; in a conversion, where a night goes by in seconds, that is never. It queued the rest of the track, and once 65536 packets had piled up (22 minutes of sound, one of a 1080p60 picture) it lost its place: it threw half of what it held away and moved the rest. On that night a sound track that had lost two packets three minutes in came out 15 minutes too long with 56% of its packets gone, and the main game picture was missing 170 MB of 1.9 GB while its length looked right. Sound has no retransmission, so on a real network every microphone loses packets. The converter now writes sequence numbers without gaps; a lost packet still shows as the gap its absence leaves in the RTP timestamps, and the `PacketOrderer` still counts it. Nothing shorter than a few minutes could have shown this, and D42's longest file was four. Tests: `convert.test.ts` (lost packets across the 16-bit wrap); the same night's files made again from its packet log.
5. *Switching camera froze the person's own tile.* Everyone else got the new camera; the page's own elements went on showing the old device's track, which had been stopped. `relayRoom.ts` now moves them. Test: `relayRoom.test.ts`. (LiveKit's client does this itself.)
6. *The live index grew without bound* (D42's open point). One `index.json` per track, rewritten whole every two seconds. **Contract change:** the index is now `live/<room>/<track>/index/<ms>.json`, files of at most 150 pieces (five minutes), each named after the time its first piece starts at; only the newest is rewritten. `liveIndexFilesFor` picks the two or three files a time range needs out of one listing, and `joinLiveIndexes` puts their pieces in order. The relay's book, the API's reader (`readLiveIndex`), both test helpers and the stories follow. `RelayTrackStorage.liveIndex` is now that prefix. The protocol version stays 1: nothing had been run with the single file outside tests. Tests: three hours of pieces in `convert.test.ts` (no write over 30 kB, no file written after its successor exists, a range in the middle needs at most three files); `relay.test.ts` in core; `relayMedia.test.ts` reads an index kept in three files.
7. *Unfinished uploads were left behind* by a relay that died while making a room's files (D42's open point). A close now ends them first, per file, before converting. Seen working against MinIO (an upload planted during a night: "cleared 1 unfinished upload left by an earlier close"). A room that is never closed again keeps its leftovers; a lifecycle rule on the real bucket should cover that. Tests: `convert.test.ts`.
8. *Markers and matches were placed with the API's clock against a zero on the relay's* (D43's open point). The API now measures the difference from the relay's health answer (`nowMs`; an answer that took over half a second is not used) and places markers, matches and the night's end with the relay's clock (`LiveRoom.mediaNow`). On one machine the difference is under a millisecond; the test runs a relay whose clock is 90 s behind. The API's fake relay did not send `nowMs`, as the real one does; it does now.
9. *A test of D43's raced*: story 5 looked for the close run as `done` at once, and it is `done` a moment after assembly when the machine is quick. It waits for it now.

Also added: `RELAY_EMPTY_ROOM_SECONDS` on the API, to try the empty-room rule without waiting five minutes; `SC_COMPANION_NETWORK=host` for `companion/docker/run.sh site`, so the companion's container reaches a site on this machine; a step in `obs-feed.mjs` (relay only) that stops a second feed from the companion and finds its key refused.

Things that looked wrong and were not: ffmpeg over WHIP sends its first half second in a burst unless told not to (`-readrate_initial_burst 0.01`), which puts a feed's first frame before the moment it was published (D42 says so); the API places such a track at zero, 0.4 s late. Chromium's second fake camera delivers a depth format that produces no picture when switched to; the third does. `mc ls --incomplete` did not show the planted upload that the relay's own listing found.

**What was run, and what it showed**

All on this machine (i9-10850K, 20 threads, other work running at a load of 2 to 10), the relay in Docker (this checkout's sources mounted into the image while fixing, the rebuilt image for the last round), MinIO and Postgres in Docker, headless Chromium 158. The last round, on the final code: the six walkthroughs, the real OBS, `relay-hard.mjs` (48 checks) and the relay's own stories (`all`, 137 checks, then `seek` and `obs`) all pass, and so does `pnpm check`.

- *The walkthroughs, against the real site on the relay*: `relay-media.mjs` (the baseline against its stand-in, 12 steps), `live-two.mjs --backend relay` (7), `live.mjs --backend relay --feeds 2` (12), `obs-feed.mjs --backend relay` (11, with the new step), `site.mjs` (15) and `smash.mjs` (12, which wants a database with no earlier Smash night in it): all pass. The `--backend` check saw `backend: "relay"`, protocol 1, and the page's socket at `/v1/signal`.
- *A real OBS through the unchanged companion* (`companion/docker/run.sh site`, a link from `POST /api/live/obs-feeds`), twice: 40 s live at 8.2 Mbit/s with no dropped frames; the room page decoded it at 1920x1080 (D38 and D44 doubted this Chromium could); the session holds picture (1920x1080, 60 fps, H.264 High) and sound starting 13 and 14 ms apart; the sound has the 440 Hz game tone at -6 dBFS and the 1000 Hz "room voices" tone at -110 and -116 dBFS, which is silence. The picture itself is black (see "Open").
- *The hard cases* are now a script, `apps/web/e2e/relay-hard.mjs`: eleven nights with two people each, against the real site, API and relay (the table below says what each showed).
- *Each assembled night was checked against `recorded.json` and the files*: every track in the session with its kind, owner and label; offsets equal to first frame minus the session's zero; lengths from ffprobe equal to last frame minus first within 40 ms (the "56 years" do not occur: the relay's files start at zero); previews made for every picture.
- *A clip through the real clipper from the relay's files* (the sync pattern: a white flash and a 3 kHz beep at the same instant every second): sound 5 ms ahead of the picture, the same at every flash.
- *A match during the night* (`MATCH_WORKFLOW=on`): "New match" and "End match" on the page, 40 s apart; the workflow's cut was in the bucket 129 s after "End match" (its second look, two minutes after the first) while the night was still being recorded; 40.10 s long, 1280x720 at 30 fps with one sound track; sound 11 ms after the picture at all 40 flashes. After the night the same run made the match's clip from the assembled files.

**A night of 32 minutes**

Two people in two Chromiums, each with a camera in two sizes and a microphone, each watching the other and one game feed on the stage; two game feeds over WHIP from ffmpeg: the real night's recording (`game-preview.mp4`, read only) re-encoded as OBS would send it, 1920x1080 at 60 fps and 8 Mbit/s with Opus, and the sync pattern at 1280x720. Eight tracks, seven browser consumers, 2.9 million packets (1500 a second, 9.9 Mbit/s) into the log. A match of two minutes in the middle, three markers, one microphone muted for a minute.

Measured every 10 s from `/proc/<pid>/stat` (user plus system time over the interval, as a share of one core) and `VmRSS`:

| | CPU, mean | Memory |
| --- | --- | --- |
| The relay's Node process | 9.7% | 259 MB at minute 1, 291 at 20, 292 at 30 |
| mediasoup's worker | 4.9% | 21 MB |
| The live recorder (42 threads) | 5.3% | 69 to 74 MB |
| **The relay in all** | **20% of one core** (largest 10 s sample 25%) | **377 MB**, 389 at the end |
| The API | 0.7% | 195 to 212 MB |

The same machine was running the two browsers (one decoding 1080p60), both ffmpeg encoders, MinIO, Postgres, the site's dev server and other people's work: 24% of its 20 threads were busy and the load was 5 to 7. Node's memory had been through earlier nights' closes before this one began (it starts near 170 MB) and stopped rising after twenty minutes. Still not measured on two vCPUs.

- Nothing failed during the night: 961 pieces of the packet log (2.30 GB) and 8200 live pieces (2.11 GB) uploaded, none retried away, no callback left waiting, the recorder never restarted. Each track's index was seven files, none over 27 kB.
- The match was cut from the live pieces while the night went on (120.0 s, in the bucket within three minutes of "End match"), from an index that was by then in three files.
- The stop: the relay made the eight files (2.10 GB) and reported the room closed 23 s later, with at most 640 MB of memory in all while it did. Assembly took another 5 min 44 s, nearly all of it encoding five half-hour previews.
- The files, after fix 4: each as long as its track (1922.25 to 1923.82 s, within 40 ms of last frame minus first), the muted minute a gap of 60.02 s in its file. Reading 5 s from near the end of the 1.9 GB picture over a signed link took ffmpeg 0.12 s, 2 requests and 29 MB (1.5% of the file).
- Picture against sound in the sync feed's two files: sound 2.0 ms after the picture at the start, 2.5 ms in the middle. At the end it is between 1 ms after and 59 ms before, in the two seconds after each of three lost sound packets: the file has no samples for a packet that never came, so until the next fragment the sound sits early by what was lost.
- Clips from those files through the real clipper took 1.0 s each (the bucket sent 13 MB and 8 MB for them, of 55 MB): sound 11 ms after the picture in the middle of the night; 7 to 47 ms before it near the end, for the same reason. A clip with the game, both cameras and every sound looks right.
- The site showed this night as 46.8 minutes long, because it was assembled before fix 4 from the file that was 15 minutes too long. The files were made again from the packet log (a second close, after removing `recorded.json`), which took 23 s.

**The lists of D42, D43 and D44, item by item**

| From | Item | Result |
| --- | --- | --- |
| D44 | Everything through the real relay and the real join | Done: the walkthroughs above. No misreading of the contract was found in the page, its fake relay or its media tool. |
| D44 | ICE restart with real media | Done. The relay's processes were frozen for about 20 s (`docker pause`): both pages showed "Reconnecting", sent `restartIce` twice each, and the same four tracks carried on 6 s after the thaw; nobody was dropped. This is also what found fix 3. |
| D44 | Switching camera or microphone with real devices | Done with Chromium's three fake cameras and two fake microphones: the same published tracks carry on, no message to the relay, the other person keeps decoding. Found fix 5. Real hardware: not here. |
| D44 | A feed from OBS on the page | Done: real OBS decoded on the stage at 1920x1080. A feed that *declares* H.264 High (ffmpeg with `-profile:v high`) is not shown by this Chromium; OBS declares constrained baseline. |
| D44 | The grace time and the 20 seconds on a real network; NAT | Not here: one machine, no TURN. The logic was run for real: a socket closed and blocked for longer than the grace time is `lost` on the page 20 s after the drop, and the relay drops the peer at the same moment. |
| D44 | Firefox and Safari | Not here. |
| D44 | Whether the recorder takes the webcam's full-size copy | It does, and it also took the first second of the small one: fix 2. |
| D44 | The `--backend` check in the walkthroughs | Done. |
| D44 | A resume for a closed room answers `no-room` | Done: the night stopped while one page's socket was down; back on a socket, its resume was answered `no-room` and the page said the night was over. |
| D43 | The real relay's answers, callback retries, files, clock, `recorded.json` | Done. Retries: the API was killed for 10 s mid-night; a track published meanwhile reached it 5 s after it came back. Clock: fix 8. |
| D43 | The page joining with a `RelayJoin`; OBS and the companion against a relay `whipUrl` | Done. |
| D43 | A real night's files through assembly and the clipper over signed links; a night-long file | Done: above and the long run. ffmpeg finds the length of the relay's files and seeks in them over HTTP from the `sidx`. |
| D43 | The live cut on GStreamer's pieces | Done, twice (40 s and two minutes, the second on a night whose index was in several files). A change of resolution inside a game feed: not tried; nothing here makes a game feed change size. |
| D43 | Deployed | Not done, by instruction. |
| D42 | A real network, Firefox, Safari, Spaces or R2, the real server's CPU | Not here. |
| D42 | Anything longer than four minutes | Done: the long run, which found fix 4. The converter's memory did not grow with the night once that was fixed. |
| D42 | `index.json` rewritten whole | Fixed: 6. |
| D42 | The recorder's abort on header extensions | Not seen: no recorder restart in any run here, the long one included. Killing it by hand: health said `restarting` then `running`, every track's live pieces resumed as part 2, and the night's files had no hole. |
| D42 | Unfinished multipart uploads | Fixed: 7. |
| D42 | A real screen share | Done with what headless Chromium offers as a screen: 1920x1080 with sound, labelled "Admin's screen" and "Admin's screen audio", watched by the other person and recorded. |
| D42 | Anchoring on a track's first five seconds; state kept in memory; no limits | Unchanged. |
| asked | A page reload mid-night | The same room and session; the relay replaced the peer; one person, two recorded tracks per source. |
| asked | A second tab | The first tab was told `elsewhere` and said so; the second took its place. |
| asked | Everyone leaving without stopping | With `RELAY_EMPTY_ROOM_SECONDS=20`: the API ended the night 21 s after the last person left and it was assembled. |
| asked | The relay killed and restarted mid-night | `relay-started` reached the API, which opened the room again 3.9 s after the kill; both pages said the connection was lost and joined again into the same session; the night's nine tracks (five before, four after) were all made into files, the first run's ending 0.4 s before the kill. |
| asked | The API killed and restarted mid-night | Media carried on between the two people; a capture card added meanwhile was in the session at the end. |
| asked | A member who is not an admin cannot stop the night | No button, and 403 from the API (`live-two.mjs`). |
| asked | An OBS feed stopped from the companion, and its key then refused | 403, while the other feed stayed live (`obs-feed.mjs`). |

**A match shown on the site** is still not built (D43). It needs: an event in `packages/core` (say `MatchCutMade`, version 1: `matchId`, `sessionId`, the file's key, the range on the session's timeline, when it was made), written by the workflow's `encode-live` step through `MatchCommands` under the idempotency key of the run; the match's read model and `MatchView` carrying the key, and the API handing out a signed link as it does for previews; a place on the room page and the session page to play it; and the session's deletion already covers the file (`sessions/<id>/`).

**Still not verified**

- A real network: NAT, packet loss, no TURN, TCP fallback; the grace time and ICE restart when a real path changes.
- Firefox and Safari; real cameras, microphones and capture cards; a phone.
- The real server (2 vCPUs): every measurement here is from a 20-thread desktop.
- DigitalOcean Spaces or R2 as the bucket, including the listing of unfinished uploads by key.
- The clip renderer service on the relay's files (clips were rendered in the API's process).
- A night of several hours; more than two people with more than two feeds for longer than the measurement of D42.
- A game feed that changes resolution during a match cut from the live pieces.
- Two machines with different clocks (fix 8 is tested with a fake relay only).

**Open**

- A sound packet that never came leaves the sound up to its length early for up to two seconds (above). Writing an empty Opus frame in its place would keep the time exact.
- The real OBS in the companion's Docker test sends a black picture (every sampled frame of the recording is at level 0, and the room page showed black live), with the right size, rate and sound. The same picture goes through a relay that only forwards packets, so this is OBS's window capture under Xvfb; it was not chased.

- A camera's first second and a half is not recorded (fix 2). Recording the small size for that moment and marking the file's size from its largest would keep it; nothing asked for it.
- A sender that bursts at its start is placed up to the burst too late when it is the night's first track (the clamp at zero).
- The match workflow looks every two minutes, so a cut appears two to four minutes after "End match". A shorter wait while the night is on would make that seconds.

## D48. Python bindings for the Smash detector, for Sam's site (decided alone, 2026-12-02; to confirm)

The owner asked for a pull request to Sam's original clip site (`pprct/smash-clips`, Python) that fills in each game's players, characters, mode and winner with our detector. Sam's uploader already finds games by sound; what it lacks is who played. So the detector got Python bindings, `crates/smash-detect-py`, released as wheels on this repository, and his uploader installs them by URL. The change to his repository is prepared, not opened; the owner reviews it and opens it.

**Choices**

- **PyO3 0.30.1 and maturin 1.16.0, abi3 for CPython 3.10 and newer**: one wheel per platform (Windows x64, macOS arm64, macOS x64, Linux x64 as manylinux_2_28). No `extension-module` feature: PyO3 0.30 leaves that to maturin, which sets `PYO3_BUILD_EXTENSION_MODULE` itself, so `cargo test` still links.
- **Its own Cargo workspace, `smash-detect` by path, and no change to `smash-detect`**. Everything it needs is already public (`decode`, `reader`, `sound`, `pipeline::observe`, `eval::games`, `tools::cut`). Another agent is renaming the crate's observations; the binding's tests read a fixture all the way through, so a rename that breaks it shows up in `cargo test` here.
- **A Python-facing shape of its own.** `read_games(recording, [(start, end), ...])` returns per game `found`, `mode`, `players` (port, name, character as the game prints it, the detector's character id, both confidences, colour, place), `winner_port` and `winner_from` (`"results"`, or `"stocks"` when no results screen was shown). Unknown is `None`. It is documented in the crate's README and does not move when the detector's internal names do. `detect()` gives the raw observations and says they may change.
- **It reads only around the games it is given** (20 s before, 75 s after, joined where close), because the caller already knows where the games are. Each given game is paired with the detected game it overlaps most.
- **The reference data is built into the module** (`build.rs` embeds `crates/smash-detect/data`) and written once to a folder in the temp directory, because `Data::load` reads a folder. An extra folder of pictures can be passed (`extra_data`), and `python -m smash_detect cut` cuts a new nickname or costume from a recording, so Sam's group can add people without a new release.
- **The GIL is released while reading**; progress comes back through a callback, which also lets Ctrl+C stop it. A missing ffmpeg raises `FfmpegNotFoundError` with how to install it.
- **The smoke test's fixture is a 50-second video made from crops already in the repository** (`tests/make-fixture.sh`: the HUD and results crops of `crates/smash-detect/tests/fixtures` and the "GAME!" splash, on black, with silence). No footage goes into git.
- **Released as a GitHub pre-release** on a `smash-detect-py-v<version>` tag by `.github/workflows/smash-detect-py.yml`, not on PyPI. Pip installs it by direct URL with environment markers, one line per platform.

**On Sam's side** (branch `smash-detector`, in the clone; not pushed): a new `uploader/read_players.py` and a step in `upload.py` after the previews are made. It reads the 720p preview (what the detector was built on), fills in only empty games, checks every filled game with his own `server/app/games.py` (`clean`), and saves `games.json` and `games-history/1.json` the way his server saves an edit, before `session.json`. `--redetect` does the same for an uploaded session and leaves everything people entered alone. Without the wheel, or if it fails, the upload is exactly as before with one line saying so. No server change.

**Measured** on the night of 2026-11-30 through his uploader's own function, with the installed wheel: all 30 games filled; mode 30/30 against the by-eye readings; names 66/66 and characters 66/66 by eye, 28/28 and 28/28 against the 12 games people labelled; winners 30/30 by eye, 8/8 against the labelled ones; nothing left empty. With the site's current games (people's labels in place), 22 more games were filled and no value a person entered changed. Five and a half minutes with two decoding threads. This is the night the detector was built from, so these numbers say the pieces fit together, not how well it does on another night.

**Open**

- Neither repository has a licence file; the owner decides.
- The wheels are unsigned and on a pre-release; pip installs them by URL with no hash pinning.
- Names read off the screen are matched to his site's roster ignoring case; a nickname nobody has cut a picture of reads as empty.

## D46. Follow-ups to the relay night (decided alone, 2026-12-02; to confirm)

The list of what D45 left wrong, item by item: what was found, what was done, and what is still open. Everything was run on the same machine as D45, the relay from its image, MinIO and Postgres in Docker.

**1. The real OBS in the companion's Docker test sent a black picture.**

*Finding.* It was OBS's window capture, not the relay, the encoder or the companion's scene. OBS on Linux captures a window (`xcomposite_input`) by turning the window's pixmap into a texture with `EGL_KHR_image_pixmap`. The container has no graphics card, so OBS renders with Mesa's software renderer (llvmpipe) on Xvfb, and that EGL does not offer the extension: OBS's log says "Cannot create EGLImage" every two seconds from the moment the window is picked, the source has no size (`GetSceneItemTransform` answers `sourceWidth` 0), and OBS encodes and sends an empty scene, black at the right size and rate, with the sound unaffected. Nothing in OBS's answers to the companion's requests says anything is wrong. The window itself was drawn (ffplay's test picture under Xvfb, seen by OBS's screen capture), the companion did apply the real window after its placeholder, and the scene item was visible and fitted; it simply had nothing to draw. So it is an artefact of the test's machine *and* a real gap in the companion: nothing told the person the feed was black.

*Fix, in the companion.* After a window is picked, and on every tick while live, the companion looks at what OBS is sending (`companion/core/src/obs/picture.rs`): a capture with no size has no picture, and a 160x90 BMP from `GetSourceScreenshot` of the scene says whether what is sent is black, and (from a fingerprint of its top bits) whether it moves. The command line prints `picture: showing, and it moves`, `black` or `none`, and the window shows a note when the feed is black or missing. On Linux under X11, when the window capture has no picture within three seconds and the window is on screen, the capture is swapped for OBS's screen capture (`xshm_input_v2`, plain copying, needs no EGL extension), cut with the scene item's crop to the window's place from `xwininfo`, and the cut follows the window when it moves; the person is told to keep the game in front. Not under Wayland (OBS's X screen capture sees nothing there), and not for a minimized window (which has no picture anywhere). Tests: `picture.rs` (BMP reading, black, still and moving, xwininfo, the screen list, the crop), `director.rs` and `feed.rs` against the fake OBS, which now has captures it cannot draw, screenshots, levels and screens.

*Fix, in the tests.* The Docker test's game window stays on top (`ffplay -alwaysontop`), as a played game is. `inside.sh` and `real-site.sh` fail unless the companion saw a moving picture and never a black or missing one, and, when OBS logged "Cannot create EGLImage", unless the companion sent the screen part. The relay's story `obs` measures the recording itself: one 64x36 grey frame a second (`pictureOf` in `scripts/lib.ts`) must be lit (its brightest tenth above video black) in nine of ten seconds and differ from the one before in nine of ten. Run against the relay: Chromium decoded 1920x1080; the companion said "showing", then that it sends the part of the screen, then "showing, and it moves"; the recording was 31 of 31 sampled seconds lit (brightest 230) and 30 of 30 changes; all 20 of the companion's own checks and every check of the story passed.

*What it means for real desktops.* Nobody has yet looked at what a companion-driven OBS sends on a real Windows or Linux desktop: the Docker test now exercises the screen-capture fallback, never `xcomposite_input` drawing a window, and the Windows capture (`window_capture`) has never been run. On a Linux desktop with a real Mesa driver (Intel, AMD) the window capture is expected to draw; with NVIDIA's driver it is not known. What is new is that a black or missing picture is now said, on every machine, instead of going out silently, and that the Linux X11 case has a way round it. The first real night should still have someone look at the feed on the room page.

**2. Sound after a lost packet.**

*Finding.* Confirmed, and worse for a player than D45 measured. The converter writes sequence numbers without gaps (D45, fix 4), so a lost Opus packet leaves only a gap in the timestamps. ffmpeg keeps that gap (D45's `sync-times.py` reads ffmpeg's timestamps, and saw the sound early only until the next fragment), but a player plays samples end to end: decoded that way, the sync pattern's sound was 20 ms early after one lost packet, 60 ms after three and 120 ms after six, and stayed so to the end of the file. Measured on the new story `loss` with the code before this change: the beeps against the flashes, second by second, 7 ms until 5 s, then -13, -53 and -113 ms.

*Fix.* In the place of a lost sound packet the converter now writes an Opus packet of one byte, a frame of length zero with the configuration of the packet before, which RFC 6716 (3.2.1) makes a lost frame: decoders fill it with concealment as long as the frame size says (`apps/relay/src/opus.ts`). One frame per frame of time in the gap, never more than the missing sequence numbers could have carried, so a sender that paused or used DTX (no number missing) keeps its gap. Losses are counted in the close's log line ("lost sound frames filled"). An unreadable packet-log piece is filled the same way. Tests: `opus.test.ts` (packet lengths for all configurations and frame counts, payload offsets, the fillers, the 2^32 wrap), `convert.test.ts`.

*Verified* with the story `loss`: the sync pattern over WHIP for 30 s, its packet log copied to a second room with six sound packets taken out (one at 5.5 s, two at 12.5 s, three at 20.5 s) and two picture packets (the frame at 8.5 s and the keyframe at 16 s), and the copy closed, which makes its files from the bucket. With this change the sound is 8 ms after the picture at every one of the 26 flashes measured, start to end (spread 0.0 ms), both files decode without an error, and the sound file has its 1501 frames and is 30.0 s long.

*The picture.* A lost picture packet needs nothing of this kind: each frame carries its own time, and the flashes after both losses were in place. What a loss costs is picture, not time: here the lost frame at 8.5 s and the lost keyframe at 16 s left 898 frames in the file of which ffmpeg showed 886 (it skips the frames that needed the lost keyframe; a player shows the last good frame meanwhile), without a decode error. A packet lost from the middle of a large frame was not exercised (the sync pattern's frames are one packet each); its frame would be damaged until the next keyframe.

*Open.* The live recorder (match cuts during the night) gets the same lost packets from its real-time jitter buffer and still leaves their gap; a match cut from live pieces can therefore drift by a lost packet's length. The match's clip after assembly comes from the fixed files.

**3. A match cut during the night, on the site within seconds.**

*Finding.* With `MATCH_WORKFLOW=on` the cut was made (D45: in the bucket 129 s after "End match") and nothing recorded or showed it. The delay was the workflow's one wait: its first look comes the moment the match ends, when the piece holding the match's last seconds is not in the bucket yet, and the next look was two minutes later.

*Fix.* A new core event, `MatchCutMade` version 1 (`matchId`, `sessionId`, `file` the bucket key, `from` and `to` on the session's timeline, `madeAt`), on the match's stream, written by the workflow's `encode-live` step through `MatchCommands.recordCut` under the idempotency key `match-cut:<match>:<from>-<to>` (the step done twice is one fact). The rules (`domain/match.ts`): only an ended match, a stretch that holds some time, a file. A new projection, `match-cuts` (table `read_match_cuts`, migration `0004_match_cuts`), keeps the newest cut per match; the match read model carries it, and `Match` in the API has an optional `cut` with a signed link (`matchView` in `http/views.ts`, made the same way as previews). The room page lists the night's ended matches under "Tonight's matches" with a Play button once one has been cut, and a session that is still being recorded or assembled offers the same ("Matches so far"); the link a video started with is kept while it plays, since the page fetches fresh links every few seconds (`MatchCuts.tsx`). The workflow still starts from the match-ended trigger; while its night is on and the pieces do not cover the match yet, it looks again after 2, 3, 5, 10, 20, 40 and 80 seconds, then at the usual two minutes (`liveWaitSeconds`; durable sleeps, so a restart keeps its place). The `NotYet` step result gained an optional `live` field, so runs stored before read as before.

*After assembly the cut stays.* The session page then shows the full viewer, and the match gets its clip from the assembled files as before. The cut is not deleted, because it is the whole match while that clip stops at the longest a clip may be (`MAX_CLIP_SECONDS`), because deleting would need a second fact and a step whose failure must not fail the match, and because it costs one match's worth of 720p30 per match, inside `sessions/<id>/`, which the session's deletion already removes. If storage ever matters, the match workflow can delete it after the match's clip is ready and record that.

*Tests.* `domainMatch.test.ts` (the rules), `workflowPlain.test.ts` (the waits, the range), `relayMatchLive.test.ts` on real Postgres with real ffmpeg (the cut is recorded, read back with the match and the session, and its view carries a link; nothing is recorded for a night with no game picture), `projectionRecordingsMatches.test.ts` (the upgrade from an older database), and on the web `viewerLogic.test.ts`, `viewerPage.test.tsx` and `livePage.test.tsx` (listed, played, closed, a fresh link does not restart a playing video).

*Verified* against the real API, site, relay, MinIO and Postgres with `MATCH_WORKFLOW=on`: `live.mjs --backend relay --match-cut` played the match from the room page **7.5 s after "End match"** (1280x720, 10.1 s long), and from the session page while it was assembling; then the rest of the walkthrough as before (ready after 30 s, playback, a clip in 2.1 s).

*Open.* Played in Chromium only. A cut is made once per run; a match corrected after its cut keeps the old cut. The match workflow is still off by default.

**4. Re-assembly.**

*Finding.* A night whose files or assembly came out wrong could only be redone by hand: D45 removed `recorded.json` and closed the room again, and the session, already assembled from the bad file, kept showing 46.8 minutes.

*Fix, in the API.* `POST /api/admin/sessions/<id>/reassemble` (admin only; 400 unless the session is assembled), and an **Assemble again** button on the admin page's storage list. It starts a `SessionReassembly` workflow run, a new one per request (its key is the session and a request id), listed in `/api/admin/workflows` like the others. The run uses the first assembly's steps (`measureAndPreview`, shared): it takes the session's recordings, on the relay with the first and last frames of the relay's current `recorded.json` where it has the same file in the room's folder (`assembly/reassemble.ts`), measures each file again, makes every preview again (same keys) and records a new core event, `SessionReassembled` version 1 (the admin's user id, length, reference track, tracks), under the idempotency key of the request. The sessions projection replaces the tracks and the length, as it does for `SessionAssembled`; markers, matches, match cuts and clips are not touched (a clip already rendered keeps its file; one asked for later uses the new placement). The domain refuses it for a session that is not assembled, and with a track twice, no tracks, or a reference track not among them.

*Fix, in the relay and the contract.* A new command, `POST /v1/rooms/<room>/files` (`RELAY_COMMAND_PATHS.remakeFiles`): the room's files are made again from its packet log as a close makes them, even when `recorded.json` exists, which is then written again with the night's first end time and sent again as `room-closed` with the same fact id (the API takes it as the same report and records nothing new). 409 while the room is open; sent while files are being made, it answers the room's state and starts nothing. The API's path is `POST /api/admin/sessions/<id>/remake-files` (admin only; 400 while recording or on LiveKit; 503 when the relay is away). Adding a command an older relay answers 405 to is additive: the protocol stays 1.

*Tests.* `domainSession.test.ts` (the rules), `reassemble.test.ts` (the record's times, which record counts), the relay's `convert.test.ts` (made again, same fact, same end time, twice the same) and `room.test.ts` (the path), and a new story in `relayNight.test.ts` on real Postgres with real ffprobe and ffmpeg on real files: a night with a marker, a match and a clip is assembled; the admin has the files made again (the fake relay now records each first frame half a second later), then assembles again; the game track moves from 0.04 s to 0.54 s, its preview is written again, one `SessionReassembled` is on the log with the admin as its cause, the markers, the match and the clip are as they were, members get 403, and the run shows `done` in the workflows list. The web: `adminPage.test.tsx`.

*Verified* on the real stack (API, Postgres, MinIO, the relay from this checkout's sources): for the night of item 3, `remake-files` answered 204 and the relay made its three files again in 0.2 s ("making its files again from the packet log", then the same `room-closed`); `reassemble` answered with the run, which was `done` within 6 s with `lastStep: record`; the session stayed ready with the same placement (the files had not changed), 1 marker, 1 match and 2 clips; the log has `SessionReassembled` version 1 with the admin's id.

*Open.* There is no button for making the files again (the API path, documented in RUNNING.md, is enough for a fix that needs a deploy anyway), and nothing tells the admin when the relay has finished: assemble again after its log says the room is closed. A reassembly while the relay is still making the files would read the old `recorded.json`.

**5. Small things.**

*(a) The protocol version.* `RELAY_PROTOCOL_VERSION` stays 1. Its comment said a changed key in storage adds one, and D45 changed the live index's layout without doing so. The comment now says what happened (before any relay ran outside tests, version 1 was changed twice without a new number: the live index's layout, D45, and the `files` command, D46) and states the rule from the first deploy on without exceptions: what an older reader can ignore or is never sent (an optional field, a notification, a callback event, a command only a newer API sends) keeps the number; anything else, including any change to a key or layout in storage, adds one.

*(b) A simulcast camera's first moment.* The relay's README now says plainly that a camera sent in two sizes is not recorded until its full size arrives (up to about 1.5 s; 0.6 s in this run), that its file starts at its first recorded frame and that `firstFrameAtMs` is that frame's time, by which the site places it. That was already so; now it is tested: `convert.test.ts` (a camera published at T whose first logged packet is at T + 1.5 s gets `firstFrameAtMs` T + 1.5 s), and the story `night` checks the real camera (first frame 0.59 s after it was published; file 30.57 s long, last minus first frame 30.57 s). The API places a file by `firstFrameAtMs` (`relayDecisions.test.ts`, story 5 of `relayNight.test.ts`).

*(c) Unfinished uploads.* The development MinIO refuses a lifecycle rule with `AbortIncompleteMultipartUpload` (tried with `mc ilm import`), and needs none: it removes uploads older than a day by itself (`stale_uploads_expiry=24h`, looked at every 6 hours). For Spaces the rule is a bucket lifecycle configuration over the S3 API, for R2 an object lifecycle rule (R2 already aborts after seven days by default); both are written up in the relay's README, from their documentation, not tried, and not added to `infra/` (not to be touched here).

**The last round, on the final code.** The relay rebuilt from this checkout (`sc-relay` image) with MinIO, the API with `LIVE_BACKEND=relay` and `MATCH_WORKFLOW=on`, the site, Postgres, headless Chromium and real OBS: the relay's stories `all` (now with `loss`, 142 checks) and `obs` pass; `live.mjs --backend relay --match-cut --feeds 2` (13 steps, the cut playable 8.0 s after "End match"), `live-two.mjs --backend relay` (7) and `obs-feed.mjs --backend relay` (11) pass; `pnpm check` and `cargo test` in `companion/` pass. One `pnpm check` in three had a single failing test that did not fail again and was not identified (the machine was busy); the next two runs passed in full. LiveKit was not run for real this time; its unit and API tests pass unchanged.

**Still not verified, beyond D45's list.** What a companion-driven OBS sends on a real Windows, macOS or Linux desktop (item 1). A lost packet in the middle of a large picture frame (item 2). The match cut in Firefox and Safari, and with a long match (item 3). Making files again for a night of hours, and a reassembly racing it (item 4). Lifecycle rules on Spaces and R2 (item 5).

## D47. The detector connected: one vocabulary, the offline pass, the live pass (decided alone, 2026-12-02; to confirm)

The Smash detector (D36), the Smash module's rules (D34), the durable workflows (D39) and the relay (D40 to D45) are joined: the game feed is watched live while the night is on, games become matches during the night through the module's rules, each ended match is cut from the live pieces (D43's workflow, unchanged), and after the night an offline pass over the recorded feed replaces the live run. **Every number below was measured on the one night there is (2026-11-30, 30 games), the night the detector's references were cut from.** Nothing is deployed; LiveKit is untouched.

**One vocabulary**

`packages/modules/smash/src/observations.ts` is the one spec; `crates/smash-detect/OBSERVATIONS.md` now only says how the crate produces it. Field by field, what changed and on which side:

| Kind | Detector before | Module before | Now | Changed |
| --- | --- | --- | --- | --- |
| all | snake_case; `"unknown"` and `null` for unread | camelCase; unread left out | camelCase, unread left out | detector |
| `screen` | `game`, `results`, `lobby`, `other`; `players`, `reason` | `menu`, `character-select`, `stage-select`, `loading`, `in-game`, `results` | `in-game`, `results`, `lobby`, `other`; `players`, `reason` | both: the detector cannot tell menus apart and the rules only ask "in game or not" |
| `go`, `game-set` | `sources`, `sound_at`, … | no data | `sources`, `soundAt`, `soundScore`, `pictureAt`, `pictureScore` (evidence, unused by the rules) | both |
| `game-set` | `stocks` array, `last_standing_port` | – | `meters: [{port, stocks}]`; the rules fill in unseen KOs from it before working out placements | both: who is left standing is the rules' call |
| `hud` | `players`, `mode`, `ports`, `final`, `since` | `meters` | `meters` (with `nameConfidence`, `characterConfidence`), `final`, `since`; the rules date a game the meters start at `since` | both; `mode` dropped (the rules work it out) |
| `ko` | `stocks_left` | `stocks`, `percent` | `stocks`, `percent` (the damage believed before the icon went) | detector |
| `percent` | `port`, `percent` | – | in the spec; the rules record nothing for it and the senders drop it (`recordedKinds`) | module |
| `results` | `players` count, `places` array, `winner_port`, … | `players: [{port, place, …}]` | `players: [{port, place}]`, and `frames`, `framesRead`, `score` as evidence | detector |
| characters | `mr-game-and-watch`, `rob` | `slug`: `mr-game-watch`, `r-o-b` | the module's ids; two reference pictures renamed | detector |

`stage`, `ko-credit` and the detailed results stay in the spec, unsent: the detector does not read them yet.

**What the rules needed.** None of D34's `TIMING` numbers had to change: with every observation of the night through the real rules and `Detection.observe` on Postgres, all 30 games were found with none extra, every start within 0.39 s and every end within 0.27 s of the truth, in both passes. What had to change was what the rules read: the `game-set`'s stock counts (so a missed last KO no longer leaves a game without a winner) and the `hud`'s `since` (a game the meters start, when its "GO!" was missed, is dated when they appeared). Both are in the scenario tests; the property tests pass unchanged.

**The whole night against what is known** (`apps/server/test/smashRealNight.test.ts`: the detector's observations through the rules and `Detection.observe` on Postgres, the live run first, then the offline run that replaces it; skipped with a message without the footage). Per reading, and without sound, in `docs/spikes/smash-detector.md`.

| | Offline pass (5 pictures a second) | Live path (1 picture a second, sound continuous) |
| --- | --- | --- |
| Games found / extra | 30 of 30 / 0 | 30 of 30 / 0 |
| Start within 1 s, end within 2 s | 30, 30 (worst 0.39 s, 0.21 s) | 30, 30 (worst 0.39 s, 0.21 s) |
| Mode; nicknames; characters | 30; 66 of 66; 66 of 66 | 30; 66 of 66; 66 of 66 |
| Winner right; placements right; results screens read | 30; 30; 28 of 28 | 30; 30; 28 of 28 |
| KOs | 153; every game's list fits its outcome | 150: 145 the same KO within 3 s, 8 missing, 5 extra; 27 of 30 games' lists fit |
| Damage numbers | 1973 (not recorded) | not sent |

The live column is the real live code (`smash-detect frames <file> --fps 1 | smash-detect live`: decoded pictures and sound through the same pipe the live decoder writes), not a subsample. Its KO misses are a last stock that blinks at high damage (three games); the winner never depended on them, because the results screen or the stock counts at "GAME!" settled it.

**The offline pass** (`apps/server/src/detection/SessionDetectionWorkflow.ts`, workflow `SessionDetection`, off unless `DETECTION_OFFLINE=on`). D39's pattern: started by `SessionAssembled` (from the moment it is switched on) and by an admin's `POST /api/admin/sessions/<id>/detect` (any night; it may name the game of a night of no game; a second request is the next attempt and replaces the first). Steps: `plan` (which game, detector and recordings; skips a night of no game, a game with no detector installed here, a night with no game feed, saying which), `detect` (the detector program as a child process over signed links made inside the step, its observations sent to `Detection.observe` under `offline-<attempt>` as they come; tried twice; one at a time on the server), `supersede`. A pass that recorded nothing at all does not supersede: it would take every live match away (seen once, on a night with two game feeds, which is why the feed read is now the one recorded longest). A crash of the program fails the step, which runs again from the start; repeats are harmless by D34's idempotency keys (tested with a stand-in that dies with SIGABRT half way).

**The lesser machinery: the command line, not Neon.** The detector runs as `smash-detect` printing JSON lines in a child process. It already reads a recording through ffmpeg, and the live decoder already writes to a pipe, so Neon (D35) would add a native addon to build and load, frames crossing into Node, and a worker process to supervise, to get what a child process gives directly: a crash ends one process. For `crates/vision` and `packages/vision` that means: the Neon binding and its worker are not on the path of any detector and stay as D35's groundwork; `packages/vision` gains the live decoder (`live/decode.py` and its image), which is game-agnostic. If no second game needs frames inside Node, the Neon binding can be retired.

**The live pass** (`apps/server/src/detection/LiveDetection.ts`, `DETECTION_LIVE=on`, relay only):

- *The relay contract* gained one command, additive and signed like the others, with no version change (`relayReaderPath` in `packages/core/src/relay.ts`): `PUT /v1/rooms/<room>/tracks/<track>/reader` with `{port, keyframeEveryMs?}` sends a copy of a live track's RTP to `127.0.0.1:<port>` (RTCP to the next port) until the track ends; the same request again changes nothing, another port moves it; `DELETE` stops it. Loopback only; no header extensions; for a picture the relay asks the publisher for a keyframe every `keyframeEveryMs` (default 1 s). The answer says the payload type and codec.
- *Who runs what.* The API supervises, in a loop every five seconds that needs nothing remembered: the nights being recorded (read side) whose game has a detector installed here, the tracks the relay has live in each room (`GET` the room), and the runs at work. For each night it starts the readers, a decoder and the detector as two child processes piped together, and starts them again when they stop (at once, then 2 s doubling to a minute for one that keeps dying). After an API restart, a relay restart, a lost callback or a crash, the next look puts things right. The relay and its recorder only send one more copy.
- *Observations in-process.* The detector's output is read by the API and handed to `Detection.observe` in the same process: no route, no new secret. The relay and the API share one small server (D38), which the loopback reader needs anyway.
- *Which feed, and when.* The first game picture published (`source: game`), with the `game-audio` track of the same publisher and feed. A change of either (a feed that ended, sound that arrived) stops the run gently (the decoder is stopped and the detector reads to the end of what it was given, so a game it was finishing is still told) and starts one on the new feed. The night's end stops it the same way.
- *Time.* The decoder runs its GStreamer pipeline on the machine's wall clock with base time zero, as the recorder does, so a picture's time is when its packets reached the relay's machine, on the relay's clock. It subtracts the picture track's `startedAtMs`; `Detection.observe` adds the track's offset from the session's zero, which is the first track's start on the same clock (D41). In the end-to-end night below, live starts were 0.01 to 0.03 s after the truth and the offline pass's 0.03 s before to 0.01 s after: the two runs place a game within 0.06 s of each other, so the offline run keeps the live run's match ids.
- *The decoder* (`packages/vision/live/decode.py`, GStreamer): Opus to 16 kHz mono continuously, and of the H.264 picture only keyframes (`avdec_h264 skip-frame=non-key`), scaled to the module's size (1280x720 RGB for Smash), written as the record stream `smash-detect live` reads. The relay's image has no decoders, and this machine's GStreamer has no RTP elements, so the decoder has an image of its own (`packages/vision/live/Dockerfile`, 816 MB, pinned like the relay's), run by the API through `DETECTION_DECODER`. On the server its packages belong in the API's image.
- *The game a night is.* A night with no game runs no detector, and the room does not know which game is played, so `NIGHT_MODULE` says which game a deployment's nights are (a night started by the relay's callbacks gets it). Unset, nights start with no game as before.
- *One picture a second* is what the detector was adapted to (`Settings::for_rate`, `smash-detect live`): windows that count frames are stretched, a KO needs three pictures over two seconds instead of five over 1.6 s, a last stock while the game is on needs six pictures in a row (a high-damage icon blinks grey about once a second), a last stock lost as "GAME!" is called may be seen in one picture, a splash in one picture at 0.7 or more is enough (no other picture of the night scored that high), damage numbers are not sent, a very clear results screen may be read from one picture, and the stock icons are learned from the first twelve pictures. Sound hits are found in a sliding half minute and told once a second of sound has followed them; the live settings wait 7.5 s for them, so the heard time dates starts and ends (a game is told about eight seconds after its "GO!" or "GAME!"). What one picture a second cannot do well: the "GO!" splash (0.8 s) is in a picture only about two times in three, and KO times are good to about a second. Without sound (a capture card from a browser has none, D41), measured over the whole night: all 30 games still found with none extra, every end within 0.85 s, players, characters and winners all right, but only 21 starts within a second: the other 9 are dated when the HUD appeared, up to 3.75 s early.

**End to end, on this machine** (`apps/web/e2e/smash-live.mjs`, the final code). The relay from its image with this checkout's sources mounted, the API with `LIVE_BACKEND=relay`, `MATCH_WORKFLOW=on` and both passes on, the site, MinIO and Postgres, all local; an admin in the room in headless Chromium with a fake camera and microphone; 1209 s of the real night (5650 s to 6859 s of `game-preview.mp4`, games 26 to 30: one 1v1 and four three-player games) published over WHIP by ffmpeg in real time (`-re`, H.264 baseline at 6 Mbit/s with a keyframe every second, Opus stereo at 128 kbit/s), the three nicknames given to people first.

- *During the night*: each game had appeared as a match by the first look 12 to 21 s after its "GO!" (the script looks every 15 s; the start itself is told about 8 s after "GO!"), with its mode, players and characters; KOs came in during the game; each ended with its winner. **Each match's cut from the live pieces was in the bucket 23 to 28 s after its game ended** (five of five; `sessions/<session>/matches/<match>.mp4`).
- *The kill*: 604 s into the feed (recording 6254 s, 111 s into game 28) the detector was killed with SIGKILL. The API logged it within a second, stopped the decoder, waited its 2 s and had a new decoder and detector reading 4.3 s after the kill. The relay's recorder, its run and the call were untouched (health `running`, same run; the relay's log shows only the reader's copy removed and set up again). Game 28 stayed one match with its players and winner; its live KOs were 0+3+2 against the offline 1+3+3 (three missed, one extra), because the restarted detector learns the stock icons afresh and did not see the KOs of its first seconds.
- *After "Stop for the night"*: assembled and detected again 181 s after the stop; the offline pass took 57 s for the 20.6 minutes (547 observations, 91 sent, 83 events) and replaced the live run.
- *The Smash pages* show the five games, their players, KOs and winners, and the stats page.

| Game (recording) | Truth | Live, as shown before the stop | Offline, after | 
| --- | --- | --- | --- |
| 26 (1v1) | pprct. (Toon Link) beat szunami (Wario) | start +0.02 s, end +0.04 s, players, characters and winner right; KOs 2+3, all 5 found | +0.01, +0.03; all right; 2+3 |
| 27 (3 players) | szunami (King K. Rool) won | +0.03, −0.03; all right; 3+1+3, all found | −0.01, −0.07; all right; 3+1+3 |
| 28 (3 players, the kill) | shelly (Incineroar) won | +0.01, −0.08; all right; KOs 0+3+2: 3 missed, 1 extra | −0.03, −0.15; all right; 1+3+3 |
| 29 (3 players) | pprct. (Donkey Kong) won | +0.03, −0.01; all right; 2+3+2: 2 missed, 1 extra | −0.03, −0.07; all right; 3+3+2 |
| 30 (3 players) | shelly won | +0.03, −0.03; all right; 3+2+2: 1 missed | −0.03, −0.09; all right; 3+3+2 |
| **All** | 5 games, 14 players | 5 of 5, none extra; 14 of 14 names and characters; 5 winners and placements right, 5 results screens read; KOs 29 of 35 found, 2 extra; 4 of 5 KO lists fit | 5 of 5; everything right; 35 KOs, 5 of 5 fit |

An earlier run of the same night, before the last two changes to the detector (a single clear splash picture, the longer wait for sound), had game 29's end 8 s late and the same kill result; the table above is the final code.

**Where it should run, and what it costs.** On the one small server, beside the relay: the reader is loopback only. Live, measured during the end-to-end night on this machine (i9-10850K, other work running, load 2.7 to 6.8): the decoder 3.0% of one core and 93 MB for a 720p30 feed at 6 Mbit/s, the detector 1.6% and 9 MB, the API's share 1.4% (60 s each; in the second run, at a load of 10 to 16, the decoder took 3.6%); the relay spike measured the same decoder at 3.1% for a 1080p60 feed. Offline, the pass reads the whole feed at five pictures a second: on this desktop 192 s for the 114-minute night with four threads (D36) and 279 s with two; on a 2-vCPU server expect it to take both cores for something like ten to twenty minutes after each night (not measured), during which clips and previews are slower. It costs nothing more than the server. If that hurts, the MicroVM of D22 and D35 is the place for it.

**Tests.** `detectionPasses.test.ts` (the decisions of both passes, the child-process runner with stand-in programs that crash, print links or go quiet, the settings, and the offline workflow on Postgres: a crash half way, the live run replaced with the match's id kept, a night of no game skipped and then detected on an admin's request); the relay's reader against a real mediasoup worker (`relay.test.ts`) and its path and body (`room.test.ts`); the rules' new scenarios (`rules.test.ts`); the real night (`smashRealNight.test.ts`); `cargo test` in `crates/smash-detect` (the live sound matcher against the offline one, the record stream). `apps/web/e2e/smash-live.mjs` is the end-to-end run.

**Open, for the owner**

- `NIGHT_MODULE` (one game per deployment) against a way to say a night's game in the room.
- The match workflow cuts each match with the times of whichever run ended it first, as D39 says; the offline pass's times differ from the live run's by tenths of a second on this night, so nothing here needed it, but a live run that misses an end by a minute would cut a long match.
- Whether the offline pass should run on the small server or in a MicroVM (cost above).
- The decoder's packages in the API's image (about 450 MB more) or a third small image the API starts.

**Not verified**

- Any other night, console, capture setup or game; the references are still this night's (D36).
- The real server: every number is from a 20-thread desktop with other work running.
- A browser capture card as the live feed (no sound: starts from the HUD), and OBS's own encoder rather than ffmpeg's.
- A dev-only gap: with the decoder in Docker, an API killed with SIGKILL leaves the decoder's container running until it is removed (`docker ps --filter label=…`); as a plain child process (the server's arrangement) it ends when its output pipe closes. Not tried on the server's arrangement.
- Two nights at once, or two game feeds watched at once (the second feed is not watched).

**Python bindings 0.2.0 (2026-12-02, after D47).** D47 changed what `smash-detect` reports (the HUD lists `meters` with camelCase confidences, `results` lists `players: [{port, place}]`, the detector no longer guesses a mode, and character ids follow the Smash module's slugs, so `mr-game-watch`, `r-o-b`, `rosalina-luma` and `banjo-kazooie`). The bindings' Python-facing output is unchanged in shape: they now read the new fields, work out the mode from the meters as their README always described (two meters `1v1`, a shared colour `teams`, otherwise `ffa`), and accept the 0.1.0 character ids as aliases so reference pictures cut with them still count. `character_id` values in the output use the new ids. The version is 0.2.0; Sam's open PR pins the 0.1.0 wheels, which keep working as published. Moving his PR to 0.2.0 needs a new tag and an edit to its `requirements.txt`.

## D49. The relay deployed on the app server (confirmed by the user, 2026-12-02)

The user confirmed D47's three open choices: `NIGHT_MODULE` stays one game per deployment (`smash`); the after-the-night detection pass will run in the MicroVM renderer; the live decoder keeps its own image. They asked for the relay version to be deployed to the test stack.

What the stack now does (`infra/src/Relay.ts`, `SC_RELAY`, on by default):

- The relay runs as a container on the **app server**, host networking, built there from `apps/relay/Dockerfile` like the site's images. Its one media port (44444, UDP and TCP) is opened on the app server's firewall.
- Its HTTP side is not public on its own port: the app server's Caddy passes `/v1/*` to it over the private address, so `RELAY_PUBLIC_URL` is the site's own origin (`https://clips.elysia.game`) and no new DNS record or certificate is needed. The API reaches it at `http://<private ip>:8787`; its callbacks come back through the site's public address.
- The API runs with `LIVE_BACKEND=relay`, `MATCH_WORKFLOW=on` and `NIGHT_MODULE=smash`. The relay writes to the same Spaces bucket the API reads.
- With the relay on, the **media server is off by default** (`SC_MEDIA=on` brings LiveKit back). Its snapshot stays.

**Not deployed yet: detection.** The live pass needs the detector and the decoder beside the API, and the offline pass's MicroVM job is not built; both are next. Until then a night records, plays back and makes clips, and matches are not found by themselves.

Also still to do: the Spaces lifecycle rule that clears unfinished multipart uploads (apps/relay/README.md); set by hand if a relay dies while closing a room.

## D50. The recorder's abort, found: Chrome's screen share (2026-12-02)

The first real test on the deployed relay (the user, Chrome, camera plus a shared tab) made the live recorder abort five times in a minute, each time the same assertion D42 recorded and could not explain: `gst_buffer_list_length (priv->hdrext_buffers) == 0` in GStreamer 1.26's `rtpbasedepayload.c`. Every track lost a few seconds of live pieces each time; the packet log and the night's files were not affected (the converter already strips extensions).

**The trigger, reproduced from the night's own packet log.** Replaying the shared tab's picture track through `rtph264depay` aborts at the same place; the camera tracks do not. The debug log shows it: an H.264 frame whose last fragment (FU-A) never came, then a packet of parameter sets (STAP-A) with a new timestamp. The depayloader finishes the broken frame and handles the new packet in one call, and its cache of header extensions is not empty when the base class expects it to be. The cache is only used when packets carry header extensions, and **they do: mediasoup sends them to the recorder's consumer although D42 asked for none** (`headerExtensions: []`); the tab's packets carry ids 1, 4, 5 and 7 (and 8 on parameter sets). Chrome's screen share sends unfinished frames far more than a camera does, so a camera night never showed it.

**Fix.** The recorder (`apps/relay/recorder/recorder.py`) and the live decoder (`packages/vision/live/decode.py`) cut the header extension out of every packet at their `udpsrc`, in a pad probe, before any depayloader sees it, as the converter already did in Node. The probe copies the packet (a buffer from `udpsrc` cannot be changed in place) and costs a copy of each packet. Tried on the night's packets sent in real time to the recorder: before, the same abort; after, the whole minute recorded as 42 pieces, each starting on a keyframe and decoding.

D42's "avoided, not explained" is now explained, and the avoidance it relied on (asking mediasoup for no extensions) did not hold.

## D51. Discord sign-in (asked for by the user, 2026-12-02; built, not deployed)

The user set up a Discord app (redirect `https://clips.elysia.game/api/auth/callback/discord`) and keeps its id and secret in the 1Password note "elysia - discord app". "Continue with Discord" is added beside email and password, not in place of them.

- **BetterAuth's own Discord provider** (1.7.29), scopes `identify` and `email`, on only when `DISCORD_CLIENT_ID` and `DISCORD_CLIENT_SECRET` are both set. The page asks `GET /api/public/sign-in-options` whether to show the button.
- **The invite rule is unchanged and covers Discord.** It sits on user creation, so a first Discord sign-in needs an invite like the email form. The return from Discord carries no header of ours, so the invite page puts the token in a cookie (`INVITE_COOKIE`, `Path=/api/auth`, `SameSite=Lax`, ten minutes) before leaving; the server reads it where it reads the header and clears it on the callback's answer (not before: the request that leaves for Discord carries it too, which a test caught). Whether an invite was used is now decided by whether an account was created, not by a 200: the callback answers with a redirect either way. Without an invite, Discord sign-in creates nothing and the sign-in page says how to get one.
- **No automatic linking to email accounts.** BetterAuth links a Discord sign-in to an existing account with the same email only if that account's email is verified, and ours never are (the site sends no mail). That default is kept: dropping it would let anyone with an invite sign up under a friend's address and then be handed the friend's Discord sign-in. Instead a signed-in person presses **Link Discord** in the top bar (`linkSocial`); since they prove both sides, a Discord account with a different email may be linked (`allowDifferentEmails`, which affects only that explicit step).
- **Deploying**: the stack reads the id and secret from `SC_DISCORD_CLIENT_ID`/`SC_DISCORD_CLIENT_SECRET` or else from the 1Password note through `op` (`SC_DISCORD_OP_ITEM`), and passes them to the API; the secret as a redacted value. A deploy that cannot read them stops with a message, so Discord sign-in never disappears silently; `SC_DISCORD=off` deploys without it. Nothing is in git.

Tested: the whole round trip against real BetterAuth and Postgres with only Discord's two endpoints faked (an invite in the cookie makes the account with its role and uses the invite; none makes nothing and says why; a linked account signs in with no invite; an email account with the same address is not taken over), the pages' requests and cookie, the error sentences, and the settings. Not tried: a real Discord sign-in; that needs the deploy.
