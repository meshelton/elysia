// The relay's HTTP front: the API's signed commands, WHIP for OBS, health, and
// the upgrade to the page's WebSocket. It checks signatures and shapes and
// calls relay.ts.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import * as Schema from "effect/Schema";
import { Id, RELAY_COMMAND_PATHS, RELAY_SIGNAL_PATH, RELAY_SIGNATURE_HEADER, RELAY_WHIP_PATH, RelayReaderRequest, verifyRelayRequest } from "@smash-clips/core";
import type { Config } from "./config.ts";
import type { Relay } from "./relay.ts";
import { signalling } from "./signal.ts";

const isId = Schema.is(Id);
const readerRequest = Schema.decodeUnknownOption(RelayReaderRequest);

/** A reader request's body, or undefined when it is not one. */
export const decodeReaderRequest = (body: string): RelayReaderRequest | undefined => {
  try {
    const found = readerRequest(JSON.parse(body));
    return found._tag === "Some" ? found.value : undefined;
  } catch {
    return undefined;
  }
};
const MAX_BODY_BYTES = 256 * 1024;

const readBody = async (request: IncomingMessage): Promise<string | undefined> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
};

const sendJson = (response: ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};
const sendError = (response: ServerResponse, status: number, message: string) => sendJson(response, status, { error: message });

/** The pieces of a command's path: `/v1/rooms/<room>[/close | /files | /peers/<peer> | /tracks/<track>/reader]`. Undefined for anything else. */
export const parseRoomPath = (pathname: string): { room: string; rest: "" | "close" | "files" | "peer" | "reader"; peer?: string; track?: string } | undefined => {
  const parts = pathname.split("/");
  if (parts.length < 4 || parts[0] !== "" || parts[1] !== "v1" || parts[2] !== "rooms") return undefined;
  let room: string;
  let peer: string | undefined;
  let track: string | undefined;
  try {
    room = decodeURIComponent(parts[3]!);
    if (parts.length === 6 && parts[4] === "peers") peer = decodeURIComponent(parts[5]!);
    if (parts.length === 7 && parts[4] === "tracks" && parts[6] === "reader") track = decodeURIComponent(parts[5]!);
  } catch {
    return undefined;
  }
  if (track !== undefined && track !== "") return { room, rest: "reader", track };
  if (parts.length === 4) return { room, rest: "" };
  if (parts.length === 5 && parts[4] === "close") return { room, rest: "close" };
  if (parts.length === 5 && parts[4] === "files") return { room, rest: "files" };
  if (peer !== undefined && peer !== "") return { room, rest: "peer", peer };
  return undefined;
};

export const startHttp = (config: Config, relay: Relay): Promise<{ server: Server; close: () => Promise<void> }> => {
  const signal = signalling(relay);

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://relay");
    const method = request.method ?? "GET";
    const path = url.pathname;

    if (method === "GET" && path === RELAY_COMMAND_PATHS.health) return sendJson(response, 200, relay.health());

    // WHIP. The bearer is the feed's token; relay.ts checks it.
    if (path === RELAY_WHIP_PATH || path.startsWith(`${RELAY_WHIP_PATH}/`)) {
      const authorization = request.headers.authorization;
      const resource = path === RELAY_WHIP_PATH ? undefined : decodeURIComponent(path.slice(RELAY_WHIP_PATH.length + 1));
      if (method === "POST" && resource === undefined) {
        const body = await readBody(request);
        if (body === undefined) return sendError(response, 400, "the offer is too large");
        const answer = await relay.whipPost(authorization, body, request.socket.localAddress);
        response.writeHead(answer.status, answer.headers ?? { "content-type": "text/plain" });
        return response.end(answer.body ?? "");
      }
      if (method === "DELETE" && resource !== undefined) {
        const answer = await relay.whipDelete(authorization, resource);
        response.writeHead(answer.status, { "content-type": "text/plain" });
        return response.end(answer.body ?? "");
      }
      if (method === "PATCH" && resource !== undefined) {
        // Trickle ICE: nothing to do, mediasoup is ICE-lite and the answer had every candidate.
        response.writeHead(204);
        return response.end();
      }
      if (method === "OPTIONS") {
        response.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, DELETE, PATCH", "access-control-allow-headers": "authorization, content-type" });
        return response.end();
      }
      return sendError(response, 405, "WHIP is POST, DELETE and PATCH");
    }

    // Everything else is a command from the API and must be signed.
    const isCommand = path === RELAY_COMMAND_PATHS.rooms || path.startsWith(`${RELAY_COMMAND_PATHS.rooms}/`) || (config.debug && path === "/v1/debug/stats");
    if (!isCommand) return sendError(response, 404, "not found");
    const body = await readBody(request);
    if (body === undefined) return sendError(response, 400, "the body is too large");
    const header = request.headers[RELAY_SIGNATURE_HEADER];
    const signed = await verifyRelayRequest(config.secret, { direction: "command", method, path: request.url ?? "/", body }, Array.isArray(header) ? header[0] : header, Date.now());
    if (!signed) {
      // Loud, because health is not signed: an API with the wrong secret sees a healthy relay until this.
      console.error(`relay: REFUSED a command (${method} ${path}): its signature is ${header === undefined ? "missing" : "wrong or too old"}. If the API sent it, RELAY_SECRET differs between the two, or their clocks are more than five minutes apart.`);
      return sendError(response, 401, "the signature is missing, wrong or too old");
    }

    if (method === "GET" && path === "/v1/debug/stats") return sendJson(response, 200, await relay.debugStats());
    if (method === "GET" && path === RELAY_COMMAND_PATHS.rooms) return sendJson(response, 200, relay.listRooms());

    const target = parseRoomPath(path);
    if (!target) return sendError(response, 404, "not found");
    if (!isId(target.room)) return sendError(response, 400, "the room is not a UUID");
    if (target.rest === "" && method === "PUT") {
      const opened = await relay.openRoom(target.room);
      return opened.status === 200 ? sendJson(response, 200, opened.state) : sendError(response, opened.status, opened.message);
    }
    if (target.rest === "" && method === "GET") {
      const state = relay.roomState(target.room);
      return state ? sendJson(response, 200, state) : sendError(response, 404, "the relay does not have that room");
    }
    if (target.rest === "close" && method === "POST") return sendJson(response, 202, relay.closeRoom(target.room));
    if (target.rest === "files" && method === "POST") {
      const remade = relay.remakeFiles(target.room);
      return remade.status === 202 ? sendJson(response, 202, remade.state) : sendError(response, remade.status, remade.message);
    }
    if (target.rest === "peer" && method === "DELETE") {
      relay.removePeer(target.room, target.peer!);
      response.writeHead(204);
      return response.end();
    }
    if (target.rest === "reader") {
      if (!isId(target.track!)) return sendError(response, 400, "the track is not a UUID");
      if (method === "DELETE") {
        relay.removeReader(target.room, target.track!);
        response.writeHead(204);
        return response.end();
      }
      if (method === "PUT") {
        const asked = decodeReaderRequest(body);
        if (asked === undefined) return sendError(response, 400, "the body must be {port, keyframeEveryMs?} with a port from 1024 to 65534");
        const set = await relay.setReader(target.room, target.track!, asked);
        return set.status === 200 ? sendJson(response, 200, set.reader) : sendError(response, set.status, set.message);
      }
    }
    return sendError(response, 405, "that method is not allowed here");
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      console.error("http:", error);
      if (!response.headersSent) sendError(response, 500, "the relay failed");
      else response.end();
    });
  });
  server.on("upgrade", (request, socket, head) => {
    const path = new URL(request.url ?? "/", "http://relay").pathname;
    if (path !== RELAY_SIGNAL_PATH) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      return socket.destroy();
    }
    signal.upgrade(request, socket, head);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.httpPort, "0.0.0.0", () =>
      resolve({
        server,
        close: async () => {
          signal.close();
          server.closeAllConnections();
          await new Promise<void>((done) => server.close(() => done()));
        },
      }),
    );
  });
};
