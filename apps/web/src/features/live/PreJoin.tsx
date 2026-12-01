import { useEffect, useId, useRef, useState } from "react";
import { mediaErrorMessage } from "./errors.ts";
import type { DeviceList, Media } from "./room.ts";

/** What to join with. Undefined means "none": join without it. */
export interface JoinChoice {
  readonly cameraId: string | undefined;
  readonly microphoneId: string | undefined;
}

const NONE = "";

/**
 * The step before joining: pick a camera and a microphone (or neither), see
 * yourself, then join. Nothing is sent to anyone from here.
 */
export function PreJoin(props: {
  media: Media;
  /** Undefined while the browser is still being asked. */
  devices: DeviceList | undefined;
  joining: boolean;
  onJoin: (choice: JoinChoice) => void;
}) {
  const { media, devices, joining, onJoin } = props;
  // Undefined until the user picks: then the first device is the choice.
  const [pickedCamera, setPickedCamera] = useState<string>();
  const [pickedMicrophone, setPickedMicrophone] = useState<string>();
  const [previewError, setPreviewError] = useState<string>();
  const video = useRef<HTMLVideoElement>(null);
  const cameraSelect = useId();
  const microphoneSelect = useId();

  const cameraId = pickedCamera ?? devices?.cameras[0]?.id ?? NONE;
  const microphoneId = pickedMicrophone ?? devices?.microphones[0]?.id ?? NONE;

  useEffect(() => {
    if (cameraId === NONE) return;
    let wanted = true;
    let close = () => {};
    setPreviewError(undefined);
    media.openPreview(cameraId).then(
      (preview) => {
        // The camera changed, or the page moved on, while this one was opening.
        if (!wanted) return preview.stop();
        const detach = video.current ? preview.attach(video.current) : () => {};
        close = () => {
          detach();
          preview.stop();
        };
      },
      (error: unknown) => {
        if (wanted) setPreviewError(mediaErrorMessage(error, "camera"));
      },
    );
    return () => {
      wanted = false;
      close();
    };
  }, [media, cameraId]);

  if (!devices) return <p className="live-muted">Looking for your camera and microphone…</p>;

  const problems = [
    devices.cameraError !== undefined
      ? mediaErrorMessage(devices.cameraError, "camera")
      : devices.cameras.length === 0
        ? "No camera was found."
        : undefined,
    devices.microphoneError !== undefined
      ? mediaErrorMessage(devices.microphoneError, "microphone")
      : devices.microphones.length === 0
        ? "No microphone was found."
        : undefined,
    previewError,
  ].filter((problem) => problem !== undefined);

  return (
    <form
      className="live-prejoin"
      onSubmit={(event) => {
        event.preventDefault();
        onJoin({
          cameraId: cameraId === NONE ? undefined : cameraId,
          microphoneId: microphoneId === NONE ? undefined : microphoneId,
        });
      }}
    >
      <div className="live-preview">
        {cameraId === NONE ? (
          <p className="live-muted">Camera off</p>
        ) : (
          <video ref={video} className="live-mirrored" autoPlay playsInline muted aria-label="Your camera" />
        )}
      </div>
      <div className="live-fields">
        <label htmlFor={cameraSelect}>Camera</label>
        <select id={cameraSelect} value={cameraId} onChange={(event) => setPickedCamera(event.target.value)}>
          <option value={NONE}>No camera</option>
          {devices.cameras.map((device) => (
            <option key={device.id} value={device.id}>
              {device.label}
            </option>
          ))}
        </select>
        <label htmlFor={microphoneSelect}>Microphone</label>
        <select
          id={microphoneSelect}
          value={microphoneId}
          onChange={(event) => setPickedMicrophone(event.target.value)}
        >
          <option value={NONE}>No microphone</option>
          {devices.microphones.map((device) => (
            <option key={device.id} value={device.id}>
              {device.label}
            </option>
          ))}
        </select>
      </div>
      {problems.length > 0 && (
        <div role="alert" className="live-error">
          {problems.map((problem) => (
            <p key={problem}>{problem}</p>
          ))}
          <p className="live-muted">You can still join to watch and listen.</p>
        </div>
      )}
      <button type="submit" className="primary" disabled={joining}>
        {joining ? "Joining…" : "Join"}
      </button>
    </form>
  );
}
