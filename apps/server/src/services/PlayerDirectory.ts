/** Everyone who appears in games, with the in-game names they are known by. Read side, eventually consistent. */
import type { KnownPlayer } from "@smash-clips/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { ReadModelError } from "./ReadModels.ts";

export interface PlayerDirectoryShape {
  /**
   * Every player in order of registration, merged ones included (with
   * `mergedInto` set and no names: their names moved to the player that
   * replaced them).
   */
  readonly list: Effect.Effect<ReadonlyArray<KnownPlayer>, ReadModelError>;
}

export class PlayerDirectory extends Context.Service<PlayerDirectory, PlayerDirectoryShape>()(
  "SmashClips.PlayerDirectory",
) {}
