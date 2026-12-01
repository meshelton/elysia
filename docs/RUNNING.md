# Running it

## On your own machine

Everything runs locally, including a real LiveKit that records to a local bucket. Needs Docker, Node 26, pnpm, ffmpeg and (for the walkthroughs) Chromium.

```sh
pnpm install
scripts/dev-services.sh up        # Postgres and a bucket; writes .env.dev
scripts/dev-services.sh live      # LiveKit, Egress, Ingress and Redis; adds to .env.dev
set -a; source .env.dev; set +a
node apps/server/src/app/main.ts  # the API, port 3000
pnpm --filter @smash-clips/web dev   # the site, http://localhost:5173
```

Sign in as `admin@example.com` with the password in `.env.dev`. Without the `live` step the site works and the Live page says the room is off.

- `node apps/server/src/app/seed.ts --title "Test night"` makes a ready session from generated video.
- `node apps/web/e2e/site.mjs` walks the viewer, clipper, admin page, invites and share links in Chromium.
- `node apps/web/e2e/live.mjs` runs a whole night: join, game feed, match, "Clip that!", stop, assembly, playback.
- `node apps/web/e2e/live-two.mjs` puts two people in the room.
- `node apps/web/e2e/obs-feed.mjs` goes live with OBS (D29), with ffmpeg 8 or newer standing in for OBS and the script for the desktop companion: link, trade-in, a stream over WHIP, the feed in the room, the recording in the session.
- `scripts/dev-services.sh down` stops everything and deletes its data.

To send a feed by hand the way OBS does, press **Go live with OBS** on the Live page, copy the code out of the "Open the companion again" link, and trade it in. Locally the WHIP address is `http://127.0.0.1:8085/w`.

```sh
curl -s -H 'content-type: application/json' -d '{"code":"<code>"}' http://localhost:5173/api/companion/feeds
ffmpeg -re -f lavfi -i testsrc2=size=1280x720:rate=30 -f lavfi -i sine=sample_rate=48000 \
  -c:v libx264 -profile:v baseline -bf 0 -g 60 -pix_fmt yuv420p -b:v 3000k -c:a libopus -ac 2 \
  -f whip -authorization <streamKey> <whipUrl>
```

`pnpm check` runs the pin check, the typecheck and every test. It needs Docker for one throwaway Postgres.

## A game night on the real site

The stack is in `infra/`. It costs money while it is up, so nothing here runs by itself.

1. `pnpm stack:up` in `infra/` creates both servers, or adds the media server to a stack that was left with only the app server. Allow about ten minutes.
2. `source infra/scripts/site-env.sh` prints the site's address and the first admin's sign-in.
3. Everyone opens the Live page and joins. Recording starts with the first camera, microphone or game feed. A PC game goes in with **Go live with OBS**, which needs the desktop companion (`companion/`) installed on that PC.
4. An admin presses **Stop for the night**. The session appears in the list a few minutes later.
5. `pnpm stack:media-off` removes the media server and keeps the site. `pnpm stack:down` removes everything, including the recordings bucket (D17).

Wait for the session to show as ready before step 5: the sweep (D27) finishes a night whose media server has gone, but only from recordings that were already uploaded.
