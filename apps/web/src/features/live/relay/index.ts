/**
 * The relay room in a real browser. Importing this file brings in
 * `mediasoup-client`, so the page imports it only when it is needed
 * (`../backend.ts`).
 */
import type { LiveRoom } from "../room.ts";
import { browserRelayDeps } from "./browser.ts";
import { createRelayRoom } from "./relayRoom.ts";

export const createBrowserRelayRoom = (): LiveRoom => createRelayRoom(browserRelayDeps());
