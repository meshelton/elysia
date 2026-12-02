/**
 * Adds a seeded Smash night to a running site's database and bucket
 * (`seed/smashNight.ts` says what is in it):
 *
 *   node apps/server/src/app/seed-smash.ts
 *   node apps/server/src/app/seed-smash.ts --stage live              # the live run only; prints the session id
 *   node apps/server/src/app/seed-smash.ts --stage offline --session <id>   # then the offline run that replaces it
 *
 * It needs the same environment as the server.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { Id } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { parseArgs } from "node:util";
import { ModuleServicesLive } from "../modules/installed.ts";
import { ReadModelsPostgres } from "../projections/index.ts";
import { SHORTEST_NIGHT_SECONDS, seedSmashNight } from "../seed/smashNight.ts";
import { readConfig } from "./config.ts";
import { mediaStore, writeSide } from "./layers.ts";

const { values } = parseArgs({
  options: { title: { type: "string" }, duration: { type: "string" }, session: { type: "string" }, stage: { type: "string" } },
  strict: true,
});
const stage = values.stage ?? "all";
if (stage !== "live" && stage !== "offline" && stage !== "all") throw new Error("--stage must be live, offline or all");
if (values.session !== undefined && !Schema.is(Id)(values.session)) throw new Error("--session must be a UUID");
if (stage === "offline" && values.session === undefined) throw new Error("--stage offline needs --session <id>");
const duration = values.duration === undefined ? undefined : Number(values.duration);
if (duration !== undefined && !(duration >= SHORTEST_NIGHT_SECONDS)) {
  throw new Error(`--duration must be ${SHORTEST_NIGHT_SECONDS} seconds or more`);
}

const config = readConfig();
// The read side runs here too: the detector's entry point reads known nicknames from it.
const layer = ModuleServicesLive.pipe(
  Layer.provideMerge(ReadModelsPostgres),
  Layer.provideMerge(mediaStore(config)),
  Layer.provideMerge(writeSide(config)),
);

NodeRuntime.runMain(
  seedSmashNight({
    stage,
    ...(values.title === undefined ? {} : { title: values.title }),
    ...(duration === undefined ? {} : { duration }),
    ...(values.session === undefined ? {} : { sessionId: Id.make(values.session) }),
  }).pipe(
    Effect.tap((sessionId) => Effect.sync(() => console.log(`Seeded Smash night ${sessionId} (${stage})`))),
    Effect.provide(layer),
  ),
);
