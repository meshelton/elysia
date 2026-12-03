import * as Docker from "@alchemy.run/docker";
import * as Cluster from "@alchemy.run/effect-cluster";
import { Database as ClusterDatabase } from "@alchemy.run/effect-cluster/Database";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import CrossPoolCheckLive from "./src/cluster/CrossPoolCheckLive.ts";
import { Database } from "./src/cluster/Pools.ts";
import ProbeLive from "./src/cluster/ProbeLive.ts";
import * as DO from "./src/digitalocean/index.ts";
import * as Host from "./src/host/index.ts";
import { Hosts, HostsLive } from "./src/Hosts.ts";
import { deployMedia, liveKitKeys } from "./src/media/Media.ts";
import { Recordings, RecordingsLive } from "./src/Recordings.ts";
import { deployRelay, relayShape } from "./src/Relay.ts";
import { deployRenderer } from "./src/Renderer.ts";
import { deploySite } from "./src/Site.ts";

export default Alchemy.Stack(
  "SmashClips",
  {
    providers: Layer.mergeAll(DO.providers(), Host.providers(), Docker.providers(), Cluster.providers()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const hosts = yield* Hosts;
    const database = yield* ClusterDatabase;
    const recordings = yield* Recordings;
    if (database.network?.kind !== "docker") {
      return yield* Effect.die(new Error("the cluster database is not on a Docker network"));
    }
    // The keys outlive the media server: the API signs room tokens with them.
    const keys = yield* liveKitKeys;
    // The clip renderer: a MicroVM that costs nothing while paused (D22, D33).
    const renderer = hosts.settings.renderer ? yield* deployRenderer(hosts) : undefined;
    // The live room on the relay, beside the site on the app server (D49).
    const relay = hosts.settings.relay ? yield* relayShape(hosts) : undefined;
    const site = yield* deploySite(hosts, database, database.network.name as string, recordings, keys, hosts.media, renderer, relay);
    if (relay) yield* deployRelay(hosts, relay, recordings);
    const media = hosts.media ? yield* deployMedia(hosts, hosts.media, keys) : undefined;
    return {
      siteUrl: site.url,
      appIp: hosts.app.publicIp,
      liveKitUrl: media?.url,
      relayUrl: relay?.publicUrl,
      mediaIp: hosts.media?.publicIp,
      rendererUrl: renderer?.url,
    };
  }).pipe(Effect.provide(Layer.mergeAll(HostsLive, Database, RecordingsLive, ProbeLive, CrossPoolCheckLive))),
);
