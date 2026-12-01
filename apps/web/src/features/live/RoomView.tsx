import { useEffect, useId, useRef, useState } from "react";
import { mediaErrorMessage, type MediaThing } from "./errors.ts";
import {
  cameraOf,
  feedPickerLabel,
  type GameFeed,
  gameFeeds,
  microphoneOf,
  peopleIn,
  subscriptionChanges,
} from "./feeds.ts";
import { useRoomState } from "./hooks.ts";
import { CompanionFrame, ObsFeed } from "./ObsFeed.tsx";
import type { JoinChoice } from "./PreJoin.tsx";
import { CAMERA_PUBLISH, captureCardPublish, DEFAULT_GAME_LABEL, SCREEN_PUBLISH } from "./publish.ts";
import type { DeviceList, LiveRoom, RoomPerson, RoomTrack } from "./room.ts";

/** A video track on the page. Sound never plays through these: the room plays it. */
function TrackVideo(props: { room: LiveRoom; track: RoomTrack; label: string; className?: string }) {
  const { room, track, label, className } = props;
  const element = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (!track.ready || !element.current) return;
    return room.attach(track.sid, element.current);
  }, [room, track.sid, track.ready]);
  return <video ref={element} className={className} autoPlay playsInline muted aria-label={label} />;
}

/** Everyone's camera, name and volume. */
function People(props: { room: LiveRoom; people: ReadonlyArray<RoomPerson> }) {
  const { room, people } = props;
  // 0 to 100 per person; anyone not in here is at full volume.
  const [volumes, setVolumes] = useState<Record<string, number>>({});
  return (
    <ul className="live-strip" aria-label="People in the room">
      {people.map((person) => {
        const camera = cameraOf(person);
        const microphone = microphoneOf(person);
        const showing = camera !== undefined && !camera.muted && camera.ready;
        const silent = microphone === undefined || microphone.muted;
        const volume = volumes[person.identity] ?? 100;
        return (
          <li key={person.identity} className={person.speaking ? "live-tile speaking" : "live-tile"}>
            <div className="live-tile-picture">
              {showing ? (
                <TrackVideo
                  room={room}
                  track={camera}
                  label={`${person.name}'s camera`}
                  className={person.isLocal ? "live-mirrored" : undefined}
                />
              ) : (
                <span className="live-initial" aria-hidden="true">
                  {person.name.slice(0, 1).toUpperCase()}
                </span>
              )}
            </div>
            <p className="live-tile-name">
              {person.name}
              {person.isLocal ? " (you)" : ""}
              {silent && <span className="live-muted"> · muted</span>}
            </p>
            {!person.isLocal && (
              <input
                type="range"
                min={0}
                max={100}
                value={volume}
                aria-label={`Volume for ${person.name}`}
                onChange={(event) => {
                  const next = Number(event.target.value);
                  setVolumes((known) => ({ ...known, [person.identity]: next }));
                  room.setVolume(person.identity, "voice", next / 100);
                }}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

const NO_FEED = "";

/** The big game view, with the picker that decides which game feed this browser receives. */
function GameView(props: {
  room: LiveRoom;
  feeds: ReadonlyArray<GameFeed>;
  watched: GameFeed | undefined;
  onWatch: (feedId: string | undefined) => void;
}) {
  const { room, feeds, watched, onWatch } = props;
  const [volume, setVolume] = useState(100);
  const picker = useId();
  return (
    <section className="live-game" aria-label="Game">
      <div className="live-stage">
        {watched === undefined ? (
          <p className="live-muted">
            {feeds.length === 0 ? "No game feeds yet." : "Pick a game feed below to watch it."}
          </p>
        ) : watched.video.ready ? (
          <TrackVideo room={room} track={watched.video} label={feedPickerLabel(watched)} />
        ) : (
          <p className="live-muted">Getting the feed…</p>
        )}
      </div>
      {feeds.length > 0 && (
        <div className="live-row">
          <label htmlFor={picker}>Watch</label>
          <select
            id={picker}
            value={watched?.id ?? NO_FEED}
            onChange={(event) => onWatch(event.target.value === NO_FEED ? undefined : event.target.value)}
          >
            <option value={NO_FEED}>Nothing</option>
            {feeds.map((feed) => (
              <option key={feed.id} value={feed.id}>
                {feedPickerLabel(feed)}
              </option>
            ))}
          </select>
          {watched?.audio && !watched.mine && (
            <label className="live-row">
              Game volume
              <input
                type="range"
                min={0}
                max={100}
                value={volume}
                onChange={(event) => {
                  const next = Number(event.target.value);
                  setVolume(next);
                  room.setVolume(watched.publisherIdentity, "game", next / 100);
                }}
              />
            </label>
          )}
        </div>
      )}
    </section>
  );
}

/** Adding and stopping our own game feeds. */
function ShareControls(props: {
  room: LiveRoom;
  devices: DeviceList | undefined;
  myFeeds: ReadonlyArray<GameFeed>;
  /** The camera in use as a webcam, so it is not the one offered first as a capture card. */
  webcamId: string | undefined;
  attempt: (thing: MediaThing | "stop", action: () => Promise<void>) => Promise<boolean>;
  /** Hands a `smashclips://` link to the desktop companion. */
  openLink: (link: string) => void;
}) {
  const { room, devices, myFeeds, webcamId, attempt, openLink } = props;
  const [adding, setAdding] = useState(false);
  const [obs, setObs] = useState(false);
  const [picked, setPicked] = useState<string>();
  const [label, setLabel] = useState(DEFAULT_GAME_LABEL);
  const [busy, setBusy] = useState(false);
  const inputSelect = useId();
  const labelInput = useId();
  const echoNote = useId();

  const cameras = devices?.cameras ?? [];
  const inputId = picked ?? (cameras.find((device) => device.id !== webcamId) ?? cameras[0])?.id;
  const sharingScreen = myFeeds.some((feed) => feed.video.source.toLowerCase() === "screen_share");

  const busyWhile = async (thing: MediaThing, action: () => Promise<void>) => {
    setBusy(true);
    const worked = await attempt(thing, action);
    setBusy(false);
    return worked;
  };

  return (
    <section className="live-panel" aria-label="Your game feeds">
      <h3>Share a game</h3>
      <div className="live-row">
        <button
          type="button"
          disabled={busy || sharingScreen}
          aria-describedby={echoNote}
          onClick={() => void busyWhile("screen", () => room.shareScreen(SCREEN_PUBLISH))}
        >
          Share a screen or window
        </button>
        <button type="button" aria-expanded={adding} onClick={() => setAdding((open) => !open)}>
          Add a capture card
        </button>
        <button type="button" aria-expanded={obs} onClick={() => setObs((open) => !open)}>
          Go live with OBS
        </button>
      </div>
      <p id={echoNote} className="live-muted live-small">
        Careful with sound: a whole screen's audio includes everyone's voices from this room, and they would hear
        themselves echo. Share a tab or a single window, or leave the browser's “share audio” box unticked.
      </p>

      {adding && (
        <form
          className="live-fields"
          onSubmit={(event) => {
            event.preventDefault();
            if (inputId === undefined) return;
            void busyWhile("capture card", () => room.publishCaptureCard(inputId, captureCardPublish(label))).then(
              (worked) => {
                if (worked) setAdding(false);
              },
            );
          }}
        >
          <label htmlFor={inputSelect}>Video input</label>
          {cameras.length === 0 ? (
            <p className="live-muted">No video inputs were found. Plug the capture card in.</p>
          ) : (
            <select id={inputSelect} value={inputId} onChange={(event) => setPicked(event.target.value)}>
              {cameras.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.label}
                </option>
              ))}
            </select>
          )}
          <label htmlFor={labelInput}>Label</label>
          <input
            id={labelInput}
            type="text"
            value={label}
            maxLength={40}
            autoComplete="off"
            onChange={(event) => setLabel(event.target.value)}
          />
          <button type="submit" className="primary" disabled={busy || inputId === undefined}>
            Add this feed
          </button>
        </form>
      )}

      {obs && <ObsFeed openLink={openLink} />}
      <CompanionFrame />

      {myFeeds.length > 0 && (
        <ul className="live-feeds" aria-label="Feeds you are sharing">
          {myFeeds.map((feed) => (
            <li key={feed.id} className="live-row">
              <span>{feedPickerLabel(feed)}</span>
              {feed.isLocal ? (
                <button type="button" onClick={() => void attempt("stop", () => room.stopFeed(feed.id))}>
                  Stop<span className="live-sr"> sharing {feedPickerLabel(feed)}</span>
                </button>
              ) : (
                // OBS is sending this one, not the page: it is stopped where it was started.
                <span className="live-muted">from OBS · stop it in the companion app</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * The room once joined: the game view, everyone's cameras, our own
 * microphone, camera and devices, and our game feeds.
 */
export function RoomView(props: {
  room: LiveRoom;
  devices: DeviceList | undefined;
  /** What was picked before joining. */
  choice: JoinChoice;
  /** Something that went wrong while joining, to show once inside. */
  notice: string | undefined;
  onLeave: () => void;
  /** Hands a `smashclips://` link to the desktop companion. */
  openLink: (link: string) => void;
}) {
  const { room, devices, choice, onLeave } = props;
  const state = useRoomState(room);
  const [watchedId, setWatchedId] = useState<string>();
  const [cameraId, setCameraId] = useState(choice.cameraId);
  const [microphoneId, setMicrophoneId] = useState(choice.microphoneId);
  const [problem, setProblem] = useState(props.notice);
  const cameraSelect = useId();
  const microphoneSelect = useId();

  const feeds = gameFeeds(state.people);
  // A feed that has gone away is no longer being watched.
  const watched = feeds.find((feed) => feed.id === watchedId);

  // Keep what this browser receives in step with the room and the picker:
  // cameras and microphones always, a game feed only while it is watched.
  // Read from the room, not from this render, so running twice asks once.
  useEffect(() => {
    for (const change of subscriptionChanges(room.state().people, watched?.id)) {
      room.setSubscribed(change.sid, change.subscribed);
    }
  }, [room, state.people, watched?.id]);

  // A feed from OBS is in the room as a participant, but it is not a person.
  const people = peopleIn(state.people);
  const me = people.find((person) => person.isLocal);
  const camera = me && cameraOf(me);
  const microphone = me && microphoneOf(me);
  const cameraOn = camera !== undefined && !camera.muted;
  const microphoneOn = microphone !== undefined && !microphone.muted;

  /** Do something with a device; say so in plain words when it fails. */
  const attempt = async (thing: MediaThing | "stop", action: () => Promise<void>): Promise<boolean> => {
    setProblem(undefined);
    try {
      await action();
      return true;
    } catch (error) {
      setProblem(thing === "stop" ? "That feed could not be stopped. Try again." : mediaErrorMessage(error, thing));
      return false;
    }
  };

  // With nothing picked, the first device; with none listed, whatever the browser's default is.
  const cameraToUse = cameraId ?? devices?.cameras[0]?.id;
  const microphoneToUse = microphoneId ?? devices?.microphones[0]?.id;

  return (
    <div className="live-room">
      {state.phase === "reconnecting" && (
        <p role="status" className="live-banner">
          The connection dropped. Reconnecting…
        </p>
      )}
      {state.audioBlocked && (
        <p className="live-banner">
          Your browser is holding back the sound.{" "}
          <button type="button" onClick={() => void room.startAudio()}>
            Turn on sound
          </button>
        </p>
      )}
      {problem && (
        <p role="alert" className="live-error">
          {problem}
        </p>
      )}

      <GameView room={room} feeds={feeds} watched={watched} onWatch={setWatchedId} />
      <People room={room} people={people} />

      <section className="live-panel" aria-label="Your microphone and camera">
        <div className="live-row">
          <button
            type="button"
            onClick={() => void attempt("microphone", () => room.setMicrophone(!microphoneOn, microphoneToUse))}
          >
            {microphoneOn ? "Mute" : "Unmute"}
          </button>
          <button
            type="button"
            onClick={() => void attempt("camera", () => room.setCamera(!cameraOn, cameraToUse, CAMERA_PUBLISH))}
          >
            {cameraOn ? "Turn camera off" : "Turn camera on"}
          </button>
          <label htmlFor={microphoneSelect}>Microphone</label>
          <select
            id={microphoneSelect}
            value={microphoneToUse ?? ""}
            disabled={!devices || devices.microphones.length === 0}
            onChange={(event) => {
              const next = event.target.value;
              setMicrophoneId(next);
              // Only a microphone that is on needs switching now; otherwise this is the one used next time.
              if (microphoneOn) void attempt("microphone", () => room.setMicrophone(true, next));
            }}
          >
            {devices?.microphones.length ? null : <option value="">None found</option>}
            {devices?.microphones.map((device) => (
              <option key={device.id} value={device.id}>
                {device.label}
              </option>
            ))}
          </select>
          <label htmlFor={cameraSelect}>Camera</label>
          <select
            id={cameraSelect}
            value={cameraToUse ?? ""}
            disabled={!devices || devices.cameras.length === 0}
            onChange={(event) => {
              const next = event.target.value;
              setCameraId(next);
              if (cameraOn) void attempt("camera", () => room.setCamera(true, next, CAMERA_PUBLISH));
            }}
          >
            {devices?.cameras.length ? null : <option value="">None found</option>}
            {devices?.cameras.map((device) => (
              <option key={device.id} value={device.id}>
                {device.label}
              </option>
            ))}
          </select>
          <button type="button" className="live-push" onClick={onLeave}>
            Leave
          </button>
        </div>
      </section>

      <ShareControls
        room={room}
        devices={devices}
        myFeeds={feeds.filter((feed) => feed.mine)}
        webcamId={cameraOn ? cameraToUse : undefined}
        attempt={attempt}
        openLink={props.openLink}
      />
    </div>
  );
}
