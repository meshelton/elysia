/** The server's entry point: `node apps/server/src/app/main.ts`. Settings come from the environment (see config.ts). */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Layer from "effect/Layer";
import { serveRelaySite, serveSite } from "../http/index.ts";
import { readConfig } from "./config.ts";
import { relayServices, services } from "./layers.ts";

const config = readConfig();

// `LIVE_BACKEND` picks the media server behind the live room: LiveKit unless it says `relay`.
const server =
  config.liveBackend === "relay"
    ? serveRelaySite({ port: config.port }).pipe(Layer.provide(relayServices(config)))
    : serveSite({ port: config.port }).pipe(Layer.provide(services(config)));

NodeRuntime.runMain(Layer.launch(server));
