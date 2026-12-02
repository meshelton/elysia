/**
 * The media relay, as the API uses it: the commands of
 * `packages/core/src/relay.ts` ("The API's commands to the relay"), the two
 * tokens the API signs, and the check of a callback's signature.
 *
 * The relay is one small server that is always on, but everything here can
 * still find it away: it restarts, and it forgets its rooms when it does.
 */
import type { RelayHealth, RelayReader, RelayReaderRequest, RelayRoomList, RelayRoomState, RelaySource } from "@smash-clips/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** The relay did not answer, or answered that it cannot do this right now. */
export class RelayUnavailable extends Schema.TaggedError<RelayUnavailable>()("RelayUnavailable", {
  message: Schema.String,
}) {}

export interface RelayShape {
  /** The relay as browsers and OBS reach it, e.g. `https://relay.example.com`. */
  readonly publicUrl: string;
  readonly health: Effect.Effect<RelayHealth, RelayUnavailable>;
  /** The rooms that are open or closing. */
  readonly rooms: Effect.Effect<RelayRoomList, RelayUnavailable>;
  /**
   * `PUT`: open the room, or leave an open one as it is. `finished` when the
   * relay refuses (409): the room is closing or its night is over, and it
   * will never open again.
   */
  readonly openRoom: (room: string) => Effect.Effect<RelayRoomState | "finished", RelayUnavailable>;
  /** The room as the relay has it now, or undefined when it does not have it. */
  readonly room: (room: string) => Effect.Effect<RelayRoomState | undefined, RelayUnavailable>;
  /** End the night in this room. The relay answers at once and reports with `room-closed` when the files are made. */
  readonly closeRoom: (room: string) => Effect.Effect<void, RelayUnavailable>;
  /**
   * Make a closed room's files again from its packet log (D46). Answers at
   * once; `room-closed` follows. `open` when the room is still open there.
   */
  readonly remakeFiles: (room: string) => Effect.Effect<"started" | "open", RelayUnavailable>;
  /** Remove one peer: a feed from OBS, or a person. A peer that is not there is fine. */
  readonly removePeer: (room: string, peerId: string) => Effect.Effect<void, RelayUnavailable>;
  /**
   * A copy of a live track sent to a local port for a reader on the relay's
   * machine (the live detector, D47). Undefined when the track is not live.
   */
  readonly setReader: (room: string, trackId: string, request: RelayReaderRequest) => Effect.Effect<RelayReader | undefined, RelayUnavailable>;
  /** Stops that copy. One that is not there is fine. */
  readonly removeReader: (room: string, trackId: string) => Effect.Effect<void, RelayUnavailable>;
  /** A page token: lets this person open the relay's socket for this room. Works without the relay. */
  readonly pageToken: (input: {
    readonly room: string;
    readonly userId: string;
    readonly name: string;
    readonly publish: ReadonlyArray<RelaySource>;
    readonly watch: boolean;
  }) => Effect.Effect<string>;
  /** A WHIP token: OBS's bearer for one feed. Works without the relay. */
  readonly whipToken: (input: {
    readonly room: string;
    readonly userId: string;
    readonly name: string;
    readonly feedId: string;
    readonly label: string;
  }) => Effect.Effect<string>;
  /**
   * Whether a callback's signature is the relay's, over this exact path and
   * body, and recent. Works without the relay.
   */
  readonly verifyCallback: (request: {
    readonly path: string;
    readonly body: string;
    readonly signature: string | undefined;
  }) => Effect.Effect<boolean>;
}

export class Relay extends Context.Service<Relay, RelayShape>()("SmashClips.Relay") {}
