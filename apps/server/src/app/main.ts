/** The server's entry point: `node apps/server/src/app/main.ts`. Settings come from the environment (see config.ts). */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Layer from "effect/Layer";
import { serveHttpApp } from "../http/index.ts";
import { readConfig } from "./config.ts";
import { services } from "./layers.ts";

const config = readConfig();

NodeRuntime.runMain(Layer.launch(serveHttpApp({ port: config.port }).pipe(Layer.provide(services(config)))));
