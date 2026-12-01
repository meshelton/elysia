import * as Docker from "@alchemy.run/docker";
import * as Cluster from "@alchemy.run/effect-cluster";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Database as ClusterDatabase } from "@alchemy.run/effect-cluster/Database";
import Api, { API_PORT } from "./src/Api.ts";
import CrossPoolCheckLive from "./src/cluster/CrossPoolCheckLive.ts";
import ProbeLive from "./src/cluster/ProbeLive.ts";
import * as DO from "./src/digitalocean/index.ts";
import * as Host from "./src/host/index.ts";
import { Database } from "./src/cluster/Pools.ts";
import { Hosts, HostsLive } from "./src/Hosts.ts";
import { deployAppCaddy, deployMedia, liveKitKeys } from "./src/media/Media.ts";

export default Alchemy.Stack(
  "SmashClips",
  {
    providers: Layer.mergeAll(DO.providers(), Host.providers(), Docker.providers(), Cluster.providers()),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const hosts = yield* Hosts;
    const api = yield* Api;
    const database = yield* ClusterDatabase;
    if (database.network?.kind === "docker") {
      yield* deployAppCaddy(hosts, database.network.name as string, `api:${API_PORT}`);
    }
    // The keys outlive the media server: the API signs room tokens with them.
    const keys = yield* liveKitKeys;
    const media = hosts.media ? yield* deployMedia(hosts, hosts.media, keys) : undefined;
    return {
      app: hosts.app.hostname,
      appIp: hosts.app.publicIp,
      media: hosts.media?.hostname,
      mediaIp: hosts.media?.publicIp,
      api: api.name,
      siteUrl: `https://${hosts.app.hostname}`,
      liveKitUrl: media?.url,
    };
  }).pipe(Effect.provide(Layer.mergeAll(HostsLive, Database, ProbeLive, CrossPoolCheckLive))),
);
