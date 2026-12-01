# Spike 1: scaffold

2026-11-30. Status: **done**. No cloud resources were created.

## What worked

- pnpm workspace with four packages: `apps/web`, `apps/server`, `packages/core`, `infra`.
- Exact pins for Effect, Alchemy and the DigitalOcean SDK in one catalog (`pnpm-workspace.yaml`). Versions and reasons are in `docs/DECISIONS.md` (D3).
- `pnpm check` passes. It runs three things:
  - `check:pins`: no version ranges anywhere. Confirmed it fails when a range is introduced.
  - `typecheck`: `tsc --noEmit` in every package, on TypeScript 7.0.2.
  - `test`: 4 tests in 3 files. Two are import smoke tests: one for Effect's cluster, workflow, eventlog, http-api and sql-pg modules, one for Alchemy, its Docker and cluster providers and the DigitalOcean SDK.
- `pnpm install --frozen-lockfile` is clean, with no peer-dependency warnings and one resolved copy of `effect`.
- `doctl` is authenticated against an active account.

## What didn't

Nothing failed. Three things are thinner than a finished scaffold:

- `apps/web` and `apps/server` are placeholders. The React app and the server entry points are added by the spikes that need them.
- There is no linter or formatter yet.
- Nothing is committed.

## Divergences from DESIGN.md and CLAUDE.md

- Effect's cluster, workflow and eventlog modules are stable subpaths in 4.1.7 (`effect/cluster`, `effect/workflow`, `effect/eventlog`), not `effect/unstable/*` (D4).
- The stack lives in `infra/`, not at the workspace root as Alchemy's monorepo guide suggests (D1).
- pnpm on Node rather than Bun (D2).

## Read ahead for spike 2 (from the installed source, not yet tried)

These are readings of `@alchemy.run/effect-cluster` 2.0.0-beta.87, to be confirmed by deploying.

- `ClusterDocker.Database` takes a `context` option, so the database can target a remote SSH context.
- `ClusterDocker.SwarmPool` takes only `replicas`, `gatewayPort`, `name` and `shardGroups`. It has no `context` and no placement option. Its image and service land on the Docker CLI's current context, which `DOCKER_CONTEXT` or `DOCKER_HOST` can redirect for a whole deploy.
- `SwarmPool` builds its image on the engine it deploys to with `skipPush: true`. Alchemy's swarm docs say an image built on the manager exists only there, so a second node cannot run it without a registry.
- Alchemy has no resource for joining a node to a swarm; its docs do it by hand on the host.

Taken together, both open questions look like "no" for `SwarmPool` as shipped, which points at DESIGN.md's fallback: one single-node swarm per Droplet sharing one Postgres, or plain per-server runners.

## Recommended next

1. Start spike 2 with the DigitalOcean resources, unit-tested against a mocked SDK before anything is created.
2. Deploy the smallest shape that answers the two open questions before building the rest of the stack.
3. Use smaller Droplets than DESIGN.md's for the spike, to stay under the $100 a month limit: `s-2vcpu-4gb` ($24) for the app server and `c-2` ($42) for the media server. DESIGN.md's sizes (`s-4vcpu-8gb` at $48 plus `c-8` at $168) cost $216 a month.
