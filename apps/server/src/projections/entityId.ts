import { parseStreamId, type Id, type StreamKind } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import { ProjectionHandlerError } from "./Projection.ts";

/**
 * The id of the session, clip or player an event is about. Only a stream's
 * first event repeats the id in its payload; for the rest it is the stream id.
 */
export const entityId = (
  event: { readonly streamId: string; readonly type: string },
  kind: StreamKind,
): Effect.Effect<Id, ProjectionHandlerError> => {
  const parsed = parseStreamId(event.streamId);
  return parsed?.kind === kind
    ? Effect.succeed(parsed.id)
    : Effect.fail(
        new ProjectionHandlerError({ message: `${event.type} belongs on a ${kind} stream, not "${event.streamId}"` }),
      );
};
