/**
 * The real `Relay`: signed HTTP requests to the relay's command endpoints
 * (`RELAY_COMMAND_PATHS`), and the contract's own helpers for tokens and
 * signatures. Nothing here decides anything; `liveRoom.ts`, `callbacks.ts`
 * and `reconcile.ts` do.
 *
 * What an answer means, as the contract has it: 503 and no answer are "the
 * relay is unavailable". So is anything else that is not the documented
 * answer (a 401 means the two secrets differ, a 400 that the two sides
 * disagree about the protocol): the API cannot go on either way, and the log
 * says which it was.
 */
import {
  RELAY_COMMAND_PATHS,
  RELAY_SIGNATURE_HEADER,
  RelayHealth,
  RelayRoomList,
  RelayRoomState,
  RelayReader,
  relayReaderPath,
  signRelayRequest,
  signRelayToken,
  verifyRelayRequest,
} from "@smash-clips/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Relay, RelayUnavailable, type RelayShape } from "../services/Relay.ts";

export interface RelayConfig {
  /** The relay as browsers and OBS reach it. */
  readonly publicUrl: string;
  /** The relay as the API reaches it. */
  readonly internalUrl: string;
  /** The secret shared with the relay. Never logged. */
  readonly secret: string;
  /** How long one command may take. Default 5 seconds. */
  readonly timeoutMs?: number;
}

const withoutTrailingSlash = (url: string): string => url.replace(/\/+$/, "");

/** One display name as a token takes it: never empty, never over 200 characters. */
export const tokenName = (name: string, fallback: string): string => (name.trim() || fallback).slice(0, 200);

export const makeRelay = (config: RelayConfig): RelayShape => {
  const base = withoutTrailingSlash(config.internalUrl);
  const timeoutMs = config.timeoutMs ?? 5000;

  /** One command. Answers the status and the body's JSON (undefined when there is none). */
  const send = (method: string, path: string, options: { readonly signed?: boolean; readonly body?: string } = {}) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const headers: Record<string, string> =
        options.signed === false
          ? {}
          : {
              [RELAY_SIGNATURE_HEADER]: yield* Effect.promise(() =>
                signRelayRequest(config.secret, { direction: "command", method, path, body: options.body ?? "" }, now),
              ),
            };
      return yield* Effect.tryPromise({
        try: async (signal) => {
          const response = await fetch(`${base}${path}`, {
            method,
            headers: options.body === undefined ? headers : { ...headers, "content-type": "application/json" },
            ...(options.body === undefined ? {} : { body: options.body }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
          });
          const text = await response.text();
          let json: unknown;
          try {
            json = text === "" ? undefined : JSON.parse(text);
          } catch {
            json = undefined;
          }
          return { status: response.status, json };
        },
        // The address is ours and holds nothing secret; the cause may name it.
        catch: (cause) => new RelayUnavailable({ message: `the relay did not answer ${method} ${path}: ${String(cause)}` }),
      });
    });

  const unexpected = (method: string, path: string, status: number) =>
    Effect.logWarning(
      status === 401
        ? `the relay refused ${method} ${path} (401): RELAY_SECRET differs between the API and the relay`
        : `the relay answered ${method} ${path} with ${status}`,
    ).pipe(Effect.andThen(Effect.fail(new RelayUnavailable({ message: `the relay answered ${method} ${path} with ${status}` }))));

  const decoded = <S extends Schema.Top>(schema: S, method: string, path: string, json: unknown) =>
    Effect.suspend(() => {
      const value = Schema.decodeUnknownOption(schema as unknown as Schema.Codec<S["Type"]>)(json);
      return value._tag === "Some"
        ? Effect.succeed(value.value)
        : Effect.fail(new RelayUnavailable({ message: `the relay's answer to ${method} ${path} is not what the contract says` }));
    });

  const token = (claims: Parameters<typeof signRelayToken>[1]) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.promise(() => signRelayToken(config.secret, claims, now)));

  return {
    publicUrl: withoutTrailingSlash(config.publicUrl),
    health: Effect.gen(function* () {
      const path = RELAY_COMMAND_PATHS.health;
      const answer = yield* send("GET", path, { signed: false });
      if (answer.status !== 200) return yield* unexpected("GET", path, answer.status);
      return yield* decoded(RelayHealth, "GET", path, answer.json);
    }),
    rooms: Effect.gen(function* () {
      const path = RELAY_COMMAND_PATHS.rooms;
      const answer = yield* send("GET", path);
      if (answer.status !== 200) return yield* unexpected("GET", path, answer.status);
      return yield* decoded(RelayRoomList, "GET", path, answer.json);
    }),
    openRoom: (room) =>
      Effect.gen(function* () {
        const path = RELAY_COMMAND_PATHS.room(room);
        const answer = yield* send("PUT", path);
        if (answer.status === 409) return "finished" as const;
        if (answer.status !== 200) return yield* unexpected("PUT", path, answer.status);
        return yield* decoded(RelayRoomState, "PUT", path, answer.json);
      }),
    room: (room) =>
      Effect.gen(function* () {
        const path = RELAY_COMMAND_PATHS.room(room);
        const answer = yield* send("GET", path);
        if (answer.status === 404) return undefined;
        if (answer.status !== 200) return yield* unexpected("GET", path, answer.status);
        return yield* decoded(RelayRoomState, "GET", path, answer.json);
      }),
    closeRoom: (room) =>
      Effect.gen(function* () {
        const path = RELAY_COMMAND_PATHS.closeRoom(room);
        const answer = yield* send("POST", path);
        // 202 is the contract's answer; any 2xx means it was taken.
        if (answer.status < 200 || answer.status >= 300) return yield* unexpected("POST", path, answer.status);
      }),
    remakeFiles: (room) =>
      Effect.gen(function* () {
        const path = RELAY_COMMAND_PATHS.remakeFiles(room);
        const answer = yield* send("POST", path);
        if (answer.status === 409) return "open" as const;
        if (answer.status < 200 || answer.status >= 300) return yield* unexpected("POST", path, answer.status);
        return "started" as const;
      }),
    removePeer: (room, peerId) =>
      Effect.gen(function* () {
        const path = RELAY_COMMAND_PATHS.peer(room, peerId);
        const answer = yield* send("DELETE", path);
        // A room the relay no longer has holds no such peer either.
        if (answer.status === 404) return;
        if (answer.status < 200 || answer.status >= 300) return yield* unexpected("DELETE", path, answer.status);
      }),
    setReader: (room, trackId, request) =>
      Effect.gen(function* () {
        const path = relayReaderPath(room, trackId);
        const answer = yield* send("PUT", path, { body: JSON.stringify(request) });
        if (answer.status === 404) return undefined;
        if (answer.status !== 200) return yield* unexpected("PUT", path, answer.status);
        return yield* decoded(RelayReader, "PUT", path, answer.json);
      }),
    removeReader: (room, trackId) =>
      Effect.gen(function* () {
        const path = relayReaderPath(room, trackId);
        const answer = yield* send("DELETE", path);
        if (answer.status === 404) return;
        if (answer.status < 200 || answer.status >= 300) return yield* unexpected("DELETE", path, answer.status);
      }),
    pageToken: (input) => token({ kind: "page", ...input, name: tokenName(input.name, "Someone") }),
    whipToken: (input) =>
      token({ kind: "whip", ...input, name: tokenName(input.name, "Someone"), label: tokenName(input.label, "Game") }),
    verifyCallback: (request) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.promise(() =>
          verifyRelayRequest(
            config.secret,
            { direction: "callback", method: "POST", path: request.path, body: request.body },
            request.signature,
            now,
          ),
        ),
      ),
  };
};

export const RelayLive = (config: RelayConfig): Layer.Layer<Relay> => Layer.succeed(Relay, makeRelay(config));
