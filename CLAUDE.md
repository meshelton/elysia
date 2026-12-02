# Smash Clips 2.0

A self-hosted live room plus recording and clip platform for a friend group's game nights. It works for any game; game-specific features come from game modules (Smash Ultimate first, then Factorio).

**Source of truth: `docs/DESIGN.md`.** Read it before starting any phase. If you find a reason to diverge from it, record the decision and why in `docs/DECISIONS.md` and flag it to the user. Never diverge silently.

## Stack (details in DESIGN.md)

- **Frontend:** React, with LiveKit React components for the room.
- **Backend:** Effect v4 (HttpApi, Schema, @effect/sql-pg).
  - Effect Cluster: entities, workflows, singletons and crons, with two runner pools (app, vision).
  - Durable work (clip rendering, session assembly) runs as Effect workflows inside the API process, on Postgres (`apps/server/src/workflows/`, DECISIONS.md D39). A new job that must survive a restart is a workflow, added as `workflows/installed.ts` describes.
- **Auth:** BetterAuth (Discord sign-in, invites, roles), mounted in the Effect HTTP server.
- **Data:** event sourced. Postgres holds an append-only `events` table plus projection tables.
  - Ids are random UUIDs (never auto-increment). Matches are ordered by start time.
  - Every Observe message and webhook carries an idempotency key. Detector runs have run ids, and a new run supersedes the old one.
- **Media:** self-hosted LiveKit (server, Egress, Ingress, Redis) in single-UDP-port mode (`rtc.udp_port: 7882`). Recordings go to a new DigitalOcean Spaces bucket in NYC3 that the stack creates, over the S3 API. Don't touch the old site or its bucket; 2.0 starts with no sessions.
- **Vision:** a Rust library loaded into Node with Neon. All exports are async. It runs only on the vision runner pool, on the media server.
- **Infra:** Alchemy (Infrastructure as Effects).
  - Two DigitalOcean Droplets in NYC3 on one VPC: the app server and the media server (CPU-Optimized).
  - Alchemy has no native DigitalOcean provider. Write small custom Alchemy resources (Droplet, VPC, Firewall, SSH key, DNS record) on top of `@distilled.cloud/digitalocean`, the Effect-native DigitalOcean SDK from the Alchemy team. Source: https://github.com/alchemy-run/distilled/tree/main/packages/digitalocean. It also creates per-bucket Spaces keys and provides an S3 layer.
  - Docker runs over SSH contexts, with a Docker swarm and Caddy per server.
  - WAL-G backs up to a bucket at a second provider (Cloudflare R2 or Backblaze B2).
- **Later:** a Tauri capture companion that drives OBS through obs-websocket and WHIP.

## Suggested layout (adjust in phase 1 and record the choice)

```
apps/web/            React app
apps/server/         Effect API + cluster entities/workflows (app + vision pool entry points)
packages/core/       event schemas, core vocabulary, module interface, shared types
packages/modules/    one package per game module (smash, factorio); none needed for phases 1–5
crates/vision/       Rust + Neon vision library (phase 6+)
infra/               alchemy.run.ts and stack resources
companion/           Tauri app (phase 4)
docs/                DESIGN.md, DECISIONS.md, spike reports
```

## Working rules

- **Build order matters.** Phases 1–5 are game-agnostic. Don't add Smash or detector code before phase 6.
- **Verify APIs, don't guess them.** Effect v4's cluster, workflow and eventlog modules are `effect/cluster/*`, `effect/workflow/*` and `effect/eventlog/*` (there is no `effect/unstable`), and are still marked unstable: read them in `node_modules/effect/src` at the pinned version. Alchemy 2.0 is in beta and depends on effect release candidates. Check the current docs before writing code against them, and pin exact versions:
  - https://alchemy.run/llms.txt
  - https://effect.website/docs
  - https://docs.livekit.io
- **Keep entity and workflow code thin.** Put domain logic in plain, testable functions.
- **Version every event schema.** Old events never change; write upcasters instead.
- **Ask the user before anything that costs money or touches shared state.** That includes creating cloud resources, deploying, pushing, or changing DNS. Show the plan or diff first.
- **Secrets stay out of git.** The user supplies them: DigitalOcean API token, Spaces keys (or let the SDK create per-bucket keys), backup-bucket credentials (R2 or B2), domain, Discord OAuth app, LiveKit keys.

## Reference

The current site is https://github.com/pprct/smash-clips: FastAPI, the bucket used as a database, an ffmpeg clipper and a vanilla JS viewer. Phase 2 ports its viewer, clipper, share links and admin page. Existing sessions are not imported.
