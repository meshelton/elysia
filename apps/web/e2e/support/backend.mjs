// Which backend runs the live room a walkthrough is driving.
//
// The walkthroughs drive the page, and the page is the same on LiveKit and
// on the relay (D44), so they need no knowledge of either. What they must
// not do is pass against the wrong one: a site meant to be on the relay
// that quietly answers with LiveKit would look fine. So each walkthrough
// notes what `POST /api/live/join` answered and where the page then opened
// its socket, prints it, and with `--backend relay` (or `livekit`) fails
// unless that is what it saw.

/** Start noting a page's join answers and sockets. Call before the page joins. */
export const watchBackend = (page) => {
  const seen = { joins: [], sockets: [] };
  page.on("response", async (response) => {
    if (response.request().method() !== "POST" || !new URL(response.url()).pathname.endsWith("/api/live/join")) return;
    if (!response.ok()) return;
    const body = await response.json().catch(() => undefined);
    // An answer without `backend` is LiveKit's (`liveBackendOf`).
    if (body) seen.joins.push({ backend: body.backend ?? "livekit", version: body.version, url: body.url });
  });
  page.on("websocket", (socket) => seen.sockets.push(socket.url()));
  return {
    /** The backend of the last join answer, once the page has joined. */
    backend: () => seen.joins.at(-1)?.backend,
    /**
     * Check what was seen against `--backend`, and describe it for the log.
     * `wanted` is "relay", "livekit", or undefined for "whichever the site runs".
     */
    check: (wanted) => {
      const join = seen.joins.at(-1);
      if (!join) throw new Error("the page never got an answer from POST /api/live/join");
      if (wanted !== undefined && join.backend !== wanted) {
        throw new Error(`the site runs the live room on ${join.backend}, not on ${wanted}`);
      }
      const origin = new URL(join.url).origin;
      const socket = seen.sockets.find((url) => url.startsWith(origin));
      if (!socket) throw new Error(`the page opened no socket to ${origin} (it opened: ${seen.sockets.join(", ") || "none"})`);
      if (join.backend === "relay" && new URL(socket).pathname !== "/v1/signal") {
        throw new Error(`the relay's socket is at ${new URL(socket).pathname}, not /v1/signal`);
      }
      return join.backend === "relay" ? `relay (protocol ${join.version}), signalling at ${socket}` : `livekit at ${origin}`;
    },
  };
};

/** The `--backend` option: "relay", "livekit", or undefined when not given. */
export const wantedBackend = (args) => {
  const value = args.includes("--backend") ? args[args.indexOf("--backend") + 1] : undefined;
  if (value !== undefined && value !== "relay" && value !== "livekit") {
    throw new Error(`--backend must be relay or livekit, not ${value}`);
  }
  return value;
};
