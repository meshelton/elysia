# Where things stand (2026-12-03)

A snapshot to pick up from. The reasons behind each item are in `docs/DECISIONS.md`, and the commands are in `docs/RUNNING.md`. Note that `docs/DESIGN.md` is out of date for the live room and the hosting: LiveKit and the two servers have been replaced by the relay on one server (D38 to D49).

## What is live

The site is https://clips.elysia.game. It is the `spike` stage of the Alchemy stack in `infra/`, running on DigitalOcean in NYC3.

| Piece | Where | State |
| --- | --- | --- |
| Site, API, Postgres, Caddy, image registry | App server `sc2-spike-app` (142.93.177.255) | Running |
| Relay: mediasoup for the room, GStreamer recording (D42, D49) | Same app server, in Docker with host networking. Media on port 44444 UDP/TCP; `/v1/*` goes through Caddy | Running, with the D50 recorder fix |
| Clip and preview renderer (D33) | DigitalOcean MicroVM | Running |
| Recordings | Spaces bucket the stack created (NYC3) | In use |
| LiveKit media server (D6, D37) | None (`SC_MEDIA=on` brings it back) | Off; its snapshot is kept |

The API runs with `LIVE_BACKEND=relay`, `MATCH_WORKFLOW=on` and `NIGHT_MODULE=smash`.

Cost is about $29 a month, against the $100 a month allowed for deploy testing.

**Sign-in.** Email and password, invite-only, with roles. Since today it also offers "Continue with Discord" and "Link Discord" (D51).
- The admin is `admin@elysia.game`; the password comes from `source infra/scripts/site-env.sh`.
- Discord's id and secret are in the 1Password note "elysia - discord app". Every deploy reads them through `op`, so `op` must be signed in, or the deploy has to be run with `SC_DISCORD=off`.

**What a night does today.** The steps below run on the deployed site:
1. People join the room in a browser (camera, mic, screen or tab share) or with OBS over WHIP.
2. The relay records every track, and while the night is on it makes live pieces from which a match is cut.
3. "Stop for the night" assembles the session.
4. The viewer, clips and share links work.

The e2e walkthrough passed against the live site on 2026-12-02: a match cut played 16 s after "End match", the session was ready in 56 s, and a clip took 11 s.

**What it doesn't do yet.** Matches are not found by themselves on the server, because detection is not deployed (see below). They only exist if someone marks them.

## Verified, and not yet

**Verified on the real site:**
- The relay version, end to end (D49).
- The user's own night: camera plus a Chrome tab share. All six final files were made.
- Discord: the sign-in link the site builds points at our Discord app, with the right redirect and scopes.

**Not yet verified:**
- **A real Discord sign-in** (D51). To try it:
  1. Check that the redirect `https://clips.elysia.game/api/auth/callback/discord` is listed in the Discord app's OAuth2 settings.
  2. Open a fresh invite in a private window and use "Continue with Discord".
  3. As admin, press "Link Discord".
  4. Without an invite, the sign-in page should say one is needed.
- **The D50 recorder fix under a real tab share.** The fix was checked by replaying the failing night's packets, and the earlier test crashed only the live pieces. Another tab share on the site would confirm it.
- **The wider test list:**
  - friends from other networks;
  - Firefox, Safari and phones;
  - real OBS on a desktop through the companion (D46: only the Docker test has run it);
  - a night of hours;
  - two nights or two game feeds at once.
- **One unexplained 401** in the browser console during the e2e run.

## Next up (agreed, not started)

1. **Deploy detection** (D47, with the choices confirmed in D49). The code is done and tested locally on the real 2026-11-30 night (30 of 30 games found):
   - **Live pass:** the decoder (its own image, `packages/vision/live/Dockerfile`) and `smash-detect` run beside the API, with `DETECTION_LIVE=on`. This needs the stack to build and ship the decoder image and the detector binary to the app server.
   - **Offline pass after the night:** to run as a job in the MicroVM renderer rather than on the small server. That job is not built yet; today `SessionDetectionWorkflow` runs the detector as a child process of the API (`DETECTION_OFFLINE=on`).
2. **A Spaces lifecycle rule** that aborts unfinished multipart uploads (written up in `apps/relay/README.md`, not yet in `infra/`).

## Open items to pick from

- Password reset. It needs an email provider, and nothing sends mail today.
- Moving Sam's PR on the old site to the Python bindings 0.2.0 (D48). 0.2.0 was released on 2026-12-03 (https://github.com/meshelton/elysia/releases/tag/smash-detect-py-v0.2.0); what's left is the version change in his `requirements.txt`. The 0.1.0 wheels it pins keep working.
- Many decisions are still marked "to confirm" in `docs/DECISIONS.md` (D29 to D48). They were made alone while building and are waiting for a read.
- The live recorder still leaves a gap for a lost sound packet, so a live match cut can drift by that much. The assembled files are corrected (D46).
- Updating `docs/DESIGN.md` (and `CLAUDE.md`'s stack section) to the relay architecture, so they stop describing LiveKit.

## Where the code is

- **`apps/web`:** the React site (room page, viewer, admin, Smash pages).
- **`apps/server`:** the Effect API.
  - Auth: BetterAuth in `src/auth/`.
  - Event store and projections.
  - Durable workflows in `src/workflows/` (assembly, clips, match cuts, re-assembly, detection).
  - Detection supervisor in `src/detection/`.
- **`apps/relay`:** mediasoup relay (Node) and GStreamer recorder (`recorder/recorder.py`).
- **`apps/renderer`:** the MicroVM renderer for clips and previews.
- **`packages/core`:** events, the API contract and the relay contract.
- **`packages/modules/smash`:** the Smash rules and observation spec.
- **`packages/clipper`:** clip cutting.
- **`packages/vision`:** the live decoder.
- **`crates/smash-detect`:** the detector, plus Python bindings for Sam's site. `crates/vision` is the Neon groundwork, now unused (D47).
- **`companion/`:** Tauri capture companion that drives OBS (D30, D46).
- **`infra/`:** Alchemy stack.
  - `pnpm stack:plan` and `stack:up` deploy.
  - `stack:media-off` keeps the LiveKit server off.
  - `stack:down` removes the whole stack.
  - `src/settings.ts` lists the `SC_*` switches.

`pnpm check` runs everything: 1830 tests pass and 33 are skipped (the skipped ones need the footage or a service).

**Git:** work happens on `phase-2-foundation`, which is fast-forwarded into `main`, and both are pushed. There are no PRs.

**Footage:** the reference night is at `~/.local/share/smash-clips-footage/2026-11-30-3s/`. It is read-only and never goes in git.
