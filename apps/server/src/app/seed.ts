/**
 * Adds a generated test session to a running site's database and bucket:
 *
 *   node apps/server/src/app/seed.ts --title "Friday" --duration 20 --cameras 2 --mics 2
 *
 * It needs the same environment as the server. The server shows the session
 * as soon as its projections have read the new events.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Layer from "effect/Layer";
import { seedCli } from "../seed/index.ts";
import { readConfig } from "./config.ts";
import { mediaStore, writeSide } from "./layers.ts";

const config = readConfig();

NodeRuntime.runMain(seedCli(Layer.merge(writeSide(config), mediaStore(config))));
