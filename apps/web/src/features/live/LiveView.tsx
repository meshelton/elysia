import type { LiveJoin, LiveStatus, User } from "@smash-clips/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { run } from "../../api.ts";
import { paths } from "../../routes.ts";
import {
  apiErrorMessage,
  connectErrorMessage,
  endedMessage,
  isServiceUnavailable,
  MEDIA_SERVER_OFF,
  mediaErrorMessage,
} from "./errors.ts";
import { useDevices } from "./hooks.ts";
import { LiveControls } from "./LiveControls.tsx";
import { type JoinChoice, PreJoin } from "./PreJoin.tsx";
import { CAMERA_PUBLISH } from "./publish.ts";
import type { LiveRoom, Media } from "./room.ts";
import { RoomView } from "./RoomView.tsx";

/** What the page needs from outside React. Tests pass fakes. */
export interface LiveDeps {
  readonly media: Media;
  /** The room for what `live.join` answered, not yet connected. Which backend runs it is in the answer. */
  readonly createRoom: (join: LiveJoin) => LiveRoom | Promise<LiveRoom>;
  /** How often to ask the server whether a session is being recorded. */
  readonly pollMs: number;
  readonly now: () => number;
  /** Hands a `smashclips://` link to the desktop companion ("Go live with OBS"). */
  readonly openLink: (link: string) => void;
}

type Status =
  | { readonly state: "checking" }
  | { readonly state: "failed"; readonly message: string }
  | { readonly state: "known"; readonly value: LiveStatus };

type Stage =
  /** Not in the room: the status, then the pre-join step. */
  | { readonly name: "lobby" }
  | { readonly name: "room"; readonly room: LiveRoom; readonly choice: JoinChoice; readonly notice?: string }
  /** The night is over and the session is being assembled. */
  | { readonly name: "over" };

export function LiveView({ deps }: { deps: LiveDeps }) {
  const [status, setStatus] = useState<Status>({ state: "checking" });
  const [stage, setStage] = useState<Stage>({ name: "lobby" });
  const [me, setMe] = useState<User>();
  const [joining, setJoining] = useState(false);
  // Why we are back in the lobby, or why joining failed.
  const [problem, setProblem] = useState<string>();
  // The room we are connecting to or in, for leaving the page mid-join.
  const live = useRef<LiveRoom>(undefined);
  const mounted = useRef(true);

  const checkStatus = useCallback(async () => {
    try {
      const value = await run((api) => api.live.status());
      if (mounted.current) setStatus({ state: "known", value });
    } catch (error) {
      // One missed check while the last answer is still on screen is not worth a message.
      if (mounted.current) {
        setStatus((last) => (last.state === "known" ? last : { state: "failed", message: apiErrorMessage(error) }));
      }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void checkStatus();
    const timer = setInterval(() => void checkStatus(), deps.pollMs);
    // Only admins get "Stop for the night". If this fails the button is simply not shown.
    run((api) => api.account.me()).then(
      (user) => {
        if (mounted.current) setMe(user);
      },
      () => {},
    );
    return () => {
      mounted.current = false;
      clearInterval(timer);
      // Leaving the page leaves the room.
      void live.current?.disconnect();
      live.current = undefined;
    };
  }, [checkStatus, deps.pollMs]);

  const available = status.state === "known" && status.value.available;
  const session = status.state === "known" ? status.value.session : undefined;
  const devices = useDevices(deps.media, available && stage.name !== "over");

  // When the room ends, by our own doing or not, go where that leads.
  const room = stage.name === "room" ? stage.room : undefined;
  useEffect(() => {
    if (!room) return;
    const onChange = () => {
      const { phase, ended } = room.state();
      if (phase !== "ended") return;
      live.current = undefined;
      // Closed for everyone means the night was stopped.
      setStage((now) => (now.name === "over" || ended === "closed" ? { name: "over" } : { name: "lobby" }));
      setProblem(ended ? endedMessage(ended) : undefined);
    };
    onChange();
    return room.on(onChange);
  }, [room]);

  const join = async (choice: JoinChoice) => {
    setJoining(true);
    setProblem(undefined);
    try {
      let joined: LiveJoin;
      try {
        joined = await run((api) => api.live.join());
      } catch (error) {
        // The media server went off since the last check.
        if (isServiceUnavailable(error)) setStatus({ state: "known", value: { available: false } });
        else setProblem(`Joining failed. ${apiErrorMessage(error)}`);
        return;
      }
      let connecting: LiveRoom;
      try {
        // This is where the backend's own code is downloaded, the first time.
        connecting = await deps.createRoom(joined);
      } catch (error) {
        if (mounted.current) setProblem(connectErrorMessage(error));
        return;
      }
      // The page was left while that loaded.
      if (!mounted.current) return;
      live.current = connecting;
      try {
        await connecting.connect(joined.url, joined.token);
      } catch (error) {
        live.current = undefined;
        if (mounted.current) setProblem(connectErrorMessage(error));
        return;
      }
      // The page was left while this was connecting. Its cleanup could not
      // disconnect a room that was not connected yet, so do it now.
      if (live.current !== connecting) {
        void connecting.disconnect();
        return;
      }
      // A camera or microphone that will not start should not keep anyone out of the room.
      const failures: string[] = [];
      if (choice.microphoneId !== undefined) {
        await connecting
          .setMicrophone(true, choice.microphoneId)
          .catch((error: unknown) => failures.push(mediaErrorMessage(error, "microphone")));
      }
      if (choice.cameraId !== undefined) {
        await connecting
          .setCamera(true, choice.cameraId, CAMERA_PUBLISH)
          .catch((error: unknown) => failures.push(mediaErrorMessage(error, "camera")));
      }
      // The page was left meanwhile; its cleanup has already disconnected.
      if (live.current !== connecting) return;
      setStage({
        name: "room",
        room: connecting,
        choice,
        ...(failures.length > 0 ? { notice: failures.join(" ") } : {}),
      });
    } finally {
      if (mounted.current) setJoining(false);
    }
  };

  const recording = (
    <p role="status" className={session ? "live-recording on" : "live-recording"}>
      {session ? "Recording" : "Not recording"}
    </p>
  );

  if (stage.name === "over") {
    return (
      <section className="live-page" aria-labelledby="live-title">
        <h2 id="live-title">Live room</h2>
        <p role="status">
          That's the night. The session is being put together and will be in the sessions list in a few minutes.
        </p>
        <p>
          <Link to={paths.sessions}>Go to the sessions list</Link>
        </p>
        <button
          type="button"
          onClick={() => {
            setProblem(undefined);
            setStage({ name: "lobby" });
            void checkStatus();
          }}
        >
          Back to the live room
        </button>
      </section>
    );
  }

  if (stage.name === "room") {
    return (
      <section className="live-page" aria-labelledby="live-title">
        <header className="live-row">
          <h2 id="live-title">Live room</h2>
          {recording}
        </header>
        <RoomView
          room={stage.room}
          devices={devices}
          choice={stage.choice}
          notice={stage.notice}
          onLeave={() => void stage.room.disconnect()}
          openLink={deps.openLink}
        />
        <LiveControls
          session={session}
          isAdmin={me?.role === "admin"}
          now={deps.now}
          pollMs={deps.pollMs}
          onNightEnded={() => {
            setStage({ name: "over" });
            void stage.room.disconnect();
          }}
        />
      </section>
    );
  }

  return (
    <section className="live-page" aria-labelledby="live-title">
      <header className="live-row">
        <h2 id="live-title">Live room</h2>
        {available && recording}
      </header>
      {problem && (
        <p role="alert" className="live-error">
          {problem}
        </p>
      )}
      {status.state === "checking" && <p className="live-muted">Checking the live room…</p>}
      {status.state === "failed" && (
        <>
          <p role="alert" className="live-error">
            Could not check the live room. {status.message}
          </p>
          <button type="button" onClick={() => void checkStatus()}>
            Try again
          </button>
        </>
      )}
      {status.state === "known" && !status.value.available && (
        <>
          <p>{MEDIA_SERVER_OFF}</p>
          <button type="button" onClick={() => void checkStatus()}>
            Try again
          </button>
        </>
      )}
      {available && (
        <PreJoin media={deps.media} devices={devices} joining={joining} onJoin={(choice) => void join(choice)} />
      )}
    </section>
  );
}
