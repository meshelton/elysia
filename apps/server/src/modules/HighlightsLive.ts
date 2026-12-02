/**
 * `Highlights`: hands the events of a session's matches to the session's
 * game module and returns what it makes of them (`GameModule.highlights`).
 * Nothing here knows any game.
 */
import { streamId, type DecodedEvent } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { EventStore } from "../services/EventStore.ts";
import { Highlights } from "../services/Highlights.ts";
import { Modules } from "../services/Modules.ts";
import { PlayerDirectory } from "../services/PlayerDirectory.ts";
import { NO_MODULE_ID } from "./noModule.ts";

export const HighlightsLive: Layer.Layer<Highlights, never, EventStore | Modules | PlayerDirectory> = Layer.effect(
  Highlights,
  Effect.gen(function* () {
    const store = yield* EventStore;
    const modules = yield* Modules;
    const players = yield* PlayerDirectory;
    return {
      forSession: (session) =>
        Effect.gen(function* () {
          const module = modules.get(session.moduleId);
          if (module.id === NO_MODULE_ID || session.matches.length === 0) return [];
          // Only the matches that still count: `session.matches` has none that were replaced or deleted.
          const streams = yield* Effect.forEach(session.matches, (match) => store.readStream(streamId("match", match.id)), {
            concurrency: 8,
          });
          const events: Array<DecodedEvent> = [];
          for (const stored of streams.flat()) {
            // An event this deployment cannot read (a module since removed) is not worth losing the rest for.
            const decoded = yield* Effect.option(modules.registry.decode(stored));
            if (decoded._tag === "Some") events.push(decoded.value);
          }
          return module.highlights(events, { tracks: session.tracks, players: yield* players.list });
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning(`no highlights for session ${session.id}`, error).pipe(Effect.as([])),
          ),
        ),
    };
  }),
);
