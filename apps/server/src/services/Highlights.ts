/** A session's highlights, as its game module sees them (e.g. every KO of a Smash night). */
import type { Highlight } from "@smash-clips/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { SessionDetailRecord } from "./ReadModels.ts";

export interface HighlightsShape {
  /**
   * In time order. Empty for a session with no module, or with no matches.
   * Never fails: highlights are an extra, and a session must open without
   * them. A failure is logged and answered with none.
   */
  readonly forSession: (session: SessionDetailRecord) => Effect.Effect<ReadonlyArray<Highlight>>;
}

export class Highlights extends Context.Service<Highlights, HighlightsShape>()("SmashClips.Highlights") {}
