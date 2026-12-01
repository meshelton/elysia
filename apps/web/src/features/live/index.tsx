/**
 * The live room: join with a camera and microphone, add game feeds, watch
 * one, and mark the night as it goes ("Clip that!", matches, stop).
 *
 *   LiveView      the status, the pre-join step, the room, the end of the night
 *   PreJoin       pick devices and see yourself
 *   RoomView      the game view, the camera strip, your devices and feeds
 *   LiveControls  "Clip that!", matches, "Stop for the night"
 *   room.ts       the room and the devices as interfaces; livekitRoom.ts is the real one
 *   feeds.ts, publish.ts, time.ts, keyboard.ts, errors.ts   the logic, as plain functions
 */
import { type LiveDeps, LiveView } from "./LiveView.tsx";
import { browserMedia, createLiveKitRoom } from "./livekitRoom.ts";
import "./live.css";

const deps: LiveDeps = {
  media: browserMedia,
  createRoom: createLiveKitRoom,
  pollMs: 4000,
  now: () => Date.now(),
};

export function LivePage() {
  return <LiveView deps={deps} />;
}
