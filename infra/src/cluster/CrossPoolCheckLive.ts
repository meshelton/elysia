import { CrossPoolCheck, Probe, Whereabouts, whereabouts } from "@smash-clips/server";
import * as Effect from "effect/Effect";
import * as Activity from "effect/workflow/Activity";
import { hostname } from "node:os";
import { AppPool } from "./Pools.ts";

/** CrossPoolCheck runs on the app pool and calls Probe on the vision pool. */
export default CrossPoolCheck.make(
  { main: import.meta.url },
  Effect.gen(function* () {
    const probes = yield* Probe;
    return CrossPoolCheck.of(
      Effect.fn(function* ({ requestId }) {
        const entity = yield* Activity.make({
          name: "probe",
          success: Whereabouts,
          execute: probes.getByName(requestId).pipe(
            Effect.flatMap((probe) => probe.WhereAmI()),
            Effect.orDie,
          ),
        });
        return { workflow: whereabouts(process.env, hostname()), entity };
      }),
    );
  }).pipe(Effect.provide(AppPool)),
);
