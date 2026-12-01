/**
 * The live room's endpoints.
 *
 * PHASE 3 STUB: replaced by the package that implements this contract.
 */
import { Api } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";

const notYet = (name: string) => () => Effect.die(`${name} is not implemented yet`);

export const LiveLive = HttpApiBuilder.group(Api, "live", (handlers) =>
  handlers
    .handle("status", notYet("live.status"))
    .handle("join", notYet("live.join"))
    .handle("clipThat", notYet("live.clipThat"))
    .handle("startMatch", notYet("live.startMatch"))
    .handle("endMatch", notYet("live.endMatch")),
);

export const LiveAdminLive = HttpApiBuilder.group(Api, "liveAdmin", (handlers) =>
  handlers.handle("end", notYet("liveAdmin.end")),
);

export const LiveHandlersLive = Layer.mergeAll(LiveLive, LiveAdminLive);
