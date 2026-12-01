import { Probe, whereabouts } from "@smash-clips/server";
import * as Effect from "effect/Effect";
import { hostname } from "node:os";
import { VisionPool } from "./Pools.ts";

/** Probe runs on the vision pool. */
export default Probe.make(
  { main: import.meta.url },
  Effect.gen(function* () {
    return Effect.succeed(
      Probe.of({
        WhereAmI: () => Effect.sync(() => whereabouts(process.env, hostname())),
      }),
    );
  }).pipe(Effect.provide(VisionPool)),
);
