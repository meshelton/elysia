# Spike 4: backup

2026-11-30. Status: **deferred by the user.** Nothing was built or tested.

## What is still to do

- Postgres image with WAL-G, pushing base backups and WAL to a bucket at a second provider (Cloudflare R2 or Backblaze B2).
- One full restore into a fresh container, to a point in time, checked against known rows.
- A restore runbook with the measured duration.

## When it matters

Before phase 2 goes live. From then the event log in Postgres is the source of truth, and it sits on the app server's disk. Until there is real data, nothing is at risk.

See `docs/DECISIONS.md` (D19).
