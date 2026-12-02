// The page's WebSocket (`/v1/signal`): JSON requests in, answers and
// notifications out. This file decodes and answers; relay.ts does the work.
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import * as Schema from "effect/Schema";
import { RELAY_PING_SECONDS, type RelayErrorCode, RelayRequest, type RelayServerMessage } from "@smash-clips/core";
import { type WebSocket, WebSocketServer } from "ws";
import { type Connection, type Relay, RequestError } from "./relay.ts";

const decodeRequest = Schema.decodeUnknownOption(RelayRequest);

/** What to do with one incoming text message: a request to carry out, a refusal to send back, or nothing. */
export type Incoming = { kind: "request"; request: RelayRequest } | { kind: "refuse"; id: number; message: string } | { kind: "ignore" };

/**
 * Reads one message from a page. Something that is not a request at all is
 * ignored; a request that is not well formed but has an id is refused with
 * that id, so the page's promise does not hang.
 */
export const readIncoming = (text: string): Incoming => {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { kind: "ignore" };
  }
  const decoded = decodeRequest(json);
  if (decoded._tag === "Some") return { kind: "request", request: decoded.value };
  if (typeof json === "object" && json !== null && (json as { type?: unknown }).type === "request") {
    const { id, method } = json as { id?: unknown; method?: unknown };
    if (typeof id === "number" && Number.isInteger(id)) {
      return { kind: "refuse", id, message: typeof method === "string" ? `the request ${method} is not well formed, or is not a request this relay knows` : "the request has no method" };
    }
  }
  return { kind: "ignore" };
};

export const responseOk = (id: number, data: unknown): RelayServerMessage => ({ type: "response", id, ok: true, data });
export const responseError = (id: number, code: RelayErrorCode, message: string): RelayServerMessage => ({ type: "response", id, ok: false, error: { code, message } });

/** Attaches the signalling socket to the HTTP server's upgrades. Returns a function that closes every socket. */
export const signalling = (relay: Relay): { upgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => void; close: () => void } => {
  const server = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const sockets = new Map<WebSocket, Connection>();

  server.on("connection", (socket: WebSocket) => {
    const conn: Connection = {
      lastHeardAtMs: Date.now(),
      send: (message) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
      },
      close: () => {
        sockets.delete(socket);
        socket.close();
        // A page that does not answer the close is not waited for.
        setTimeout(() => socket.terminate(), 2000).unref();
      },
    };
    sockets.set(socket, conn);
    // Requests of one socket are carried out one after the other, in the order sent.
    let queue: Promise<void> = Promise.resolve();
    socket.on("message", (raw, isBinary) => {
      conn.lastHeardAtMs = Date.now();
      if (isBinary) return;
      const incoming = readIncoming(raw.toString());
      if (incoming.kind === "ignore") return;
      if (incoming.kind === "refuse") return conn.send(responseError(incoming.id, "invalid", incoming.message));
      const { request } = incoming;
      queue = queue.then(async () => {
        try {
          const { data, after } = await relay.handle(conn, request);
          conn.send(responseOk(request.id, data));
          after?.();
        } catch (error) {
          if (error instanceof RequestError) return conn.send(responseError(request.id, error.code, error.message));
          console.error(`signal: ${request.method} failed:`, error);
          conn.send(responseError(request.id, "internal", "the relay failed; trying again may work"));
        }
      });
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      if (!sockets.delete(socket)) return; // we closed it
      // After whatever the page sent before it went: a `leave` sent on the way out (the page does that when it is
      // hidden, without waiting for the answer) is a leave, not a dropped socket.
      queue = queue.then(() => relay.socketClosed(conn));
    });
  });

  // A socket that has said nothing for three pings is dropped, joined or not. (For a joined one relay.ts's sweep does the same and starts the grace time.)
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [socket, conn] of sockets) {
      if (now - conn.lastHeardAtMs > 3 * RELAY_PING_SECONDS * 1000 && !conn.binding) {
        sockets.delete(socket);
        socket.terminate();
      }
    }
  }, 5000);
  timer.unref();

  return {
    upgrade: (request, socket, head) => server.handleUpgrade(request, socket, head, (ws) => server.emit("connection", ws, request)),
    close: () => {
      clearInterval(timer);
      for (const socket of sockets.keys()) socket.terminate();
      server.close();
    },
  };
};
