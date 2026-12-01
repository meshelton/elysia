# First prompt for Claude Code

Paste this into Claude Code in a new, empty repo. Put `DESIGN.md` at `docs/DESIGN.md` and `CLAUDE.md` at the repo root first.

---

We're starting Smash Clips 2.0. Read `CLAUDE.md` and `docs/DESIGN.md` fully before doing anything.

Today we're doing **Phase 1: platform spikes**. Nothing in this phase is game- or detector-specific. Do the spikes one at a time, in this order.

1. **Scaffold.** Set up the monorepo from the layout in CLAUDE.md, with a package manager and TypeScript config. Pin exact versions of `effect`, the `@effect/*` packages and `alchemy`, after checking their current docs for compatible versions. Add `docs/DECISIONS.md`.
2. **Infrastructure spike.** Write the Alchemy stack in `infra/`:
   - Custom Alchemy resources for DigitalOcean (Droplet, VPC, Firewall, SSH key, DNS record), built on `@distilled.cloud/digitalocean`. Read its source and Alchemy's docs on writing resources first.
   - Two Droplets in NYC3 on one VPC (app server, plus a CPU-Optimized media server), with cloud firewalls matching DESIGN.md's "Firewall and ports".
   - A Docker context per server over SSH, and a two-node Docker swarm.
   - Postgres via Alchemy's Docker cluster database.
   - Two `SwarmPool`s (app, vision), each pinned to its server.
   - LiveKit server, Egress, Ingress and Redis as `Docker.Container`s on the media server.
   - A Caddy container per server.
   - The cluster needs one trivial entity and one trivial workflow, so we can see a call cross from the app pool to the vision pool.

   Two open questions to answer here, from the docs or by trying it:
   - Does `ClusterDocker` deploy through a remote SSH context?
   - Can a `SwarmPool` be pinned to a node?

   If either answer is no, use the fallback in DESIGN.md and record it.
3. **Recording spike.** Make a minimal page that joins a LiveKit room with a token from a tiny Effect endpoint, publishing a camera, a mic and a screen share. Set up auto egress to write every track to the bucket. Verify the files, codecs and start timestamps, and verify the webhooks arrive with valid signatures.
4. **Backup spike.** Set up WAL-G from Postgres to a second-provider bucket, then do one full restore to a fresh container and verify it.

Rules for this session:

- **Before creating any cloud resource or deploying, show me the plan and wait for my OK.**
  - Ask me for the credentials you need: DigitalOcean API token, a name for the new Spaces bucket (NYC3; the stack creates it), backup-bucket credentials (Cloudflare R2 or Backblaze B2), domain, and LiveKit API key and secret (or generate them).
  - Never commit secrets.
- **After each spike, stop and report:**
  - what worked
  - what didn't
  - any divergence from DESIGN.md, also written to `docs/DECISIONS.md`
  - what you recommend next

  Write each report to `docs/spikes/<name>.md`.
- **Keep everything destroyable.** `alchemy destroy` should leave nothing behind.
