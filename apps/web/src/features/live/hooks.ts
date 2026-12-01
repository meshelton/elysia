import { useEffect, useState, useSyncExternalStore } from "react";
import type { DeviceList, LiveRoom, Media, RoomState } from "./room.ts";

/** The room's state, re-rendering whenever it changes. */
export const useRoomState = (room: LiveRoom): RoomState => useSyncExternalStore(room.on, room.state);

/**
 * The cameras and microphones, once `enabled`. Asking is what makes the
 * browser show its permission prompt, so the page waits until there is a
 * room to join. Listed again when something is plugged in or unplugged.
 */
export const useDevices = (media: Media, enabled: boolean): DeviceList | undefined => {
  const [devices, setDevices] = useState<DeviceList>();
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const load = () =>
      void media.listDevices().then((list) => {
        if (current) setDevices(list);
      });
    load();
    const stop = media.onDevicesChanged(load);
    return () => {
      current = false;
      stop();
    };
  }, [media, enabled]);
  return devices;
};

/** The time, read again every `everyMs` while `running`. */
export const useNow = (now: () => number, running: boolean, everyMs = 1000): number => {
  const [value, setValue] = useState(now);
  useEffect(() => {
    if (!running) return;
    setValue(now());
    const timer = setInterval(() => setValue(now()), everyMs);
    return () => clearInterval(timer);
  }, [now, running, everyMs]);
  return value;
};
