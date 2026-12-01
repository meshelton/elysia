# Spike 2: infrastructure

2026-11-30. Status: **done.** Everything below was verified on real servers, including TLS once the domain was settled.

The first pass used `shelton.systems`, which does not resolve publicly, so certificates failed. The stack now uses `elysia.game` (nameservers moved from Porkbun to DigitalOcean through Porkbun's API), and both hostnames have Let's Encrypt certificates.

## What was built

One command (`pnpm stack:up` in `infra/`) creates 44 resources from nothing in 3 minutes 26 seconds:

- **DigitalOcean:** VPC, two Droplets in NYC3, a cloud firewall and a DNS record for each, through five custom Alchemy resources on `@distilled.cloud/digitalocean`.
- **Docker:** a context per server over SSH, one two-node swarm, and a private image registry.
- **Cluster:** Postgres on the app server, an app pool on the app server and a vision pool on the media server.
- **Media:** LiveKit server, Egress, Ingress and Redis as containers on the media server.
- **HTTPS:** a Caddy container on each server.
- **A spike API** on the app server that starts the cross-pool workflow.

`pnpm stack:down` removes all of it in 45 seconds.

## The two open questions

| Question | Answer |
| --- | --- |
| Does `ClusterDocker` deploy through a remote SSH context? | The database does. `SwarmPool` does not: it has no `context` option |
| Can a `SwarmPool` be pinned to a node? | No. It has no placement option, and its image only exists on the manager |

DESIGN.md's fallbacks were not needed. About 100 lines in `infra/src/cluster/Pools.ts` rebuild the database and pool on the provider's own pool builder, adding a context, a placement constraint and a registry push. The outcome is the design as drawn. Details and costs are in `docs/DECISIONS.md` (D9).

## What worked

| Check | Result |
| --- | --- |
| Custom resources against a fake API | 9 lifecycle tests through Alchemy's real plan and apply engine: create, no-op redeploy (zero writes), in-place update, replace, destroy |
| Two Droplets on one VPC | Both in NYC3 on the stack's own VPC (`10.108.16.0/20`), reaching each other on private addresses |
| Swarm | Two nodes Ready, labelled `role=app` and `role=media` |
| Pool placement | App pool, Postgres, registry and API on the app server; vision pool on the media server. Still true after forced restarts of both pools and after a from-scratch redeploy |
| Cross-pool call | A workflow on the app server called an entity on the media server and got its answer |
| Workflow durability | A run started while the vision pool was stopped. The app runner was then replaced. When the vision pool returned, the same run completed with no second start call |
| Postgres | Cluster tables present; row count unchanged across a restart of the Postgres task, which stayed on the app server |
| Firewall, TCP | From outside: 22, 80 and 443 open on both, plus 7881 on media. 2377, 5000, 5432, 6379, 7880, 7946 and 8080 not reachable |
| Firewall, UDP | Media answers a STUN request on 443 (LiveKit's TURN server). The app server answers on none |
| LiveKit API | Room created, listed and deleted with the generated key; a wrong secret gets 401 |
| Egress and Ingress | Both started and subscribed to LiveKit's Redis channels. A real recording is spike 3 |
| Media off | 43 seconds. Removed the media Droplet, firewall, DNS record, containers and swarm node. App server untouched, vision pool at zero runners |
| Media on | About 3 minutes to LiveKit and the vision pool running; cross-pool call works again |
| TLS | `clips.elysia.game` and `live.elysia.game` both serve valid Let's Encrypt certificates. The cross-pool call works over public HTTPS |
| Destroy | No Droplets, VPC, firewalls, DNS records, tags, Docker contexts or `known_hosts` entries left. The account's four other Droplets and existing SSH key were not touched |

Unit tests cover the firewall rules against DESIGN.md's list, the LiveKit and Caddy configuration, first-boot setup and the `known_hosts` helpers. `pnpm check` passes: 32 tests in 6 files.

## What didn't

- **The first domain.** I picked `shelton.systems` from the account's DNS list without checking it resolved publicly. It does not, so Let's Encrypt refused both names until the switch to `elysia.game`.
- **The media Droplet size.** `c-2` failed: NYC3 offers no CPU-Optimized sizes on this account. The spike ran on shared-CPU `s-4vcpu-8gb-amd` (D8).
- **7882/UDP is not proven end to end.** LiveKit listens on it and the firewall allows it, but it only answers a real WebRTC session. Spike 3 covers it.
- **TURN over TLS is not set up** (D11).
- **API code changes are not picked up by a plain deploy.** Alchemy planned "no changes" after an edit to the API; it took `--force --include Api`. Not yet understood.
- **Runners take 10 seconds to stop.** They do not exit on Docker's stop signal and are killed at the timeout. Deploys and scale-downs are slower for it.
- **A waiting run reports `NotStarted`,** not `Running`, while it waits on the stopped pool. Harmless here, but worth knowing before building status displays on it.

Two mistakes of mine along the way, both fixed:

- A first version of the Droplet resource would have matched the old Droplet as its own replacement. The fake-API test caught it before anything was deployed.
- A first version of the host-key cleanup used `ssh-keygen -R`, which overwrote your `~/.ssh/known_hosts.old` backup once. Your `known_hosts` itself is intact. The code now edits only its own lines.

## Divergences from DESIGN.md

All recorded in `docs/DECISIONS.md`:

- D6: the media server is ephemeral.
- D7: three extra firewall rules (22/TCP, VPC-internal traffic, 7885/UDP).
- D8: no CPU-Optimized Droplets in NYC3.
- D9: custom pinned database and pools instead of `ClusterDocker`'s.
- D10: host networking for the LiveKit containers.
- D11: TURN over TLS needs a second hostname and layer-4 routing.
- D12: where cluster code lives; the spike API runs on Bun.
- D13: spike shortcuts (local state, root SSH, trust-on-first-use host keys).

## Open items from the ephemeral media server

- **Certificates.** Each new media server would request a new certificate, and Let's Encrypt allows about five identical ones a week. Caddy's data needs to outlive the Droplet, most simply on a small DigitalOcean volume (about $0.10 a month).
- **Start-up time.** Three minutes, most of it installing Docker. A snapshot image would cut that.
- **Work while it is off.** Clip renders and offline detection wait for the next time the server is up, unless they are moved to the app server.

## Recommended next

1. Spike 3 (recording), on the stack as deployed.
2. In spike 3, measure the media server's CPU during a recording, to settle D8.
3. Give Caddy's certificates a home that outlives the media Droplet before turning it off and on regularly.

### The domain

`elysia.game`, with `clips.elysia.game` for the site and `live.elysia.game` for LiveKit. These are the stack's defaults (`SC_DOMAIN`, `SC_APP_HOST`, `SC_LIVE_HOST`). The domain is registered at Porkbun and delegated to DigitalOcean's nameservers.

The stack only adds its own two records and refuses to touch a record it did not create.
