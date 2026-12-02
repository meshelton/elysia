import type { OpenSocket } from "./signal.ts";

/**
 * The signalling's socket over the standard `WebSocket`, which browsers
 * and Node both have. An error and a close are the same thing to the
 * signalling: the socket is gone.
 */
export const openWebSocket: OpenSocket = (url, handlers) => {
  const socket = new WebSocket(url);
  let gone = false;
  const close = () => {
    if (gone) return;
    gone = true;
    handlers.close();
  };
  socket.addEventListener("open", () => handlers.open());
  socket.addEventListener("message", (event) => {
    // The contract's messages are JSON text; anything else is not for us.
    if (typeof event.data === "string") handlers.message(event.data);
  });
  socket.addEventListener("close", close);
  socket.addEventListener("error", close);
  return {
    send: (text) => socket.send(text),
    close: () => socket.close(),
  };
};
