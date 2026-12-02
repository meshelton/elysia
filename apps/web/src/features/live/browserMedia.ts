/**
 * The browser's cameras and microphones, for the step before joining and
 * the device pickers. It uses the browser alone, with neither backend's
 * library, because the page lists devices and shows a preview before it
 * knows which backend runs the room (`backend.ts`).
 */
import type { Device, DeviceList, Media } from "./room.ts";

const describe = (devices: MediaDeviceInfo[], kind: MediaDeviceKind, word: string): Device[] =>
  devices
    // Before permission is given the browser lists devices with no id.
    .filter((device) => device.kind === kind && device.deviceId !== "")
    .map((device, index) => ({ id: device.deviceId, label: device.label || `${word} ${index + 1}` }));

/** Open a device for a moment, which is what makes the browser ask for permission. */
const ask = async (constraints: MediaStreamConstraints): Promise<unknown> => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    for (const track of stream.getTracks()) track.stop();
    return undefined;
  } catch (error) {
    return error;
  }
};

export const browserMedia: Media = {
  listDevices: async (): Promise<DeviceList> => {
    if (!navigator.mediaDevices?.getUserMedia) {
      // Browsers hide cameras from pages that are not served over HTTPS.
      const error = new DOMException("no media devices", "SecurityError");
      return { cameras: [], microphones: [], cameraError: error, microphoneError: error };
    }
    // Both at once is one permission prompt. If that fails, ask for each on
    // its own, so someone with no camera still gets their microphone.
    let cameraError: unknown;
    let microphoneError: unknown;
    if ((await ask({ audio: true, video: true })) !== undefined) {
      cameraError = await ask({ video: true });
      microphoneError = await ask({ audio: true });
    }
    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    const microphones = describe(devices, "audioinput", "Microphone");
    // Chrome lists the system default a second time under these ids.
    const named = microphones.filter((device) => device.id !== "default" && device.id !== "communications");
    return {
      cameras: describe(devices, "videoinput", "Camera"),
      microphones: named.length > 0 ? named : microphones,
      ...(cameraError !== undefined ? { cameraError } : {}),
      ...(microphoneError !== undefined ? { microphoneError } : {}),
    };
  },

  onDevicesChanged: (listener) => {
    const devices = navigator.mediaDevices;
    if (!devices) return () => {};
    devices.addEventListener("devicechange", listener);
    return () => devices.removeEventListener("devicechange", listener);
  },

  openPreview: async (cameraId) => {
    const stream = await navigator.mediaDevices.getUserMedia({
      // The size a webcam is published at (`CAMERA_PUBLISH`), so the preview is what the others will see.
      video: { deviceId: { exact: cameraId }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    return {
      attach: (element) => {
        element.srcObject = stream;
        // The page's video elements are muted, so a browser lets them play without a click.
        void element.play().catch(() => {});
        return () => {
          if (element.srcObject === stream) element.srcObject = null;
        };
      },
      stop: () => {
        for (const track of stream.getTracks()) track.stop();
      },
    };
  },
};
