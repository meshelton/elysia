// Drives the live recorder (recorder/recorder.py): one GStreamer process for the
// whole relay, a pipeline per track. This side starts the process, restarts it
// when it dies, tells it which tracks to record, and keeps each track's index
// of pieces in the bucket. Media never passes through here: mediasoup sends each
// track's RTP straight to the recorder over a local UDP port.
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";

export type RecorderTrack = {
  id: string;
  kind: "audio" | "video";
  port: number;
  payloadType: number;
  /** Where pieces go, without the part: <prefix>/<part>/00000.m4s */
  prefix: string;
  /** Test hook: an S3 endpoint for this track alone. */
  endpoint?: string;
  /** Called after the recorder (re)started listening, to ask the publisher for a keyframe. */
  onListening: () => void;
};

/** One piece of a track in storage, as listed in the track's index. Times are Unix nanoseconds. */
export type Piece = { key: string; init: boolean; pts: number | null; duration: number; bytes: number };

/**
 * The muxer's buffers are stamped 1000 hours ahead of the pipeline's time (the
 * H.264 timestamper adds that so decode times can never be negative); the MP4
 * pieces themselves carry the true time. Take it off for the index.
 */
const MUXER_OFFSET_NS = 1000 * 3600 * 1e9;

type Live = { track: RecorderTrack; part: number; pieces: Piece[]; dirty: boolean };

export class LiveRecorder {
  private child: ChildProcess | undefined;
  private live = new Map<string, Live>();
  private stopped = false;
  /** For the measurements and tests. */
  pid: number | undefined;
  restarts = 0;
  lastStats: { threads: number; rssKb: number; tracks: number } | undefined;
  log: { at: number; text: string }[] = [];

  private readonly command: string[];
  private readonly putIndex: (key: string, body: Uint8Array) => Promise<void>;

  constructor(command: string[], putIndex: (key: string, body: Uint8Array) => Promise<void>) {
    this.command = command;
    this.putIndex = putIndex;
    this.start();
    setInterval(() => void this.writeIndexes(), 2000).unref();
  }

  private note(text: string) {
    this.log.push({ at: Date.now(), text });
    console.log(`recorder: ${text}`);
  }

  private start() {
    const [program, ...args] = this.command;
    const child = spawn(program!, args, { stdio: ["pipe", "pipe", "inherit"] });
    this.child = child;
    this.pid = child.pid;
    createInterface({ input: child.stdout! }).on("line", (line) => this.onEvent(line));
    child.on("exit", (code, signal) => {
      if (this.stopped) return;
      this.note(`exited (${signal ?? code}); restarting`);
      this.restarts++;
      setTimeout(() => this.start(), 200);
    });
  }

  private send(command: object) {
    this.child?.stdin?.write(JSON.stringify(command) + "\n");
  }

  private onEvent(line: string) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event["event"] === "ready") {
      this.note(`ready (pid ${this.pid})`);
      // After a restart every live track starts a new part.
      for (const entry of this.live.values()) this.listen(entry);
    } else if (event["event"] === "piece") {
      const entry = this.live.get(event["id"] as string);
      if (!entry) return;
      const n = event["n"] as number;
      entry.pieces.push({
        // Object 00000 is the init piece alone. Piece n of the muxer is object
        // n + 1, which the S3 sink writes with the init piece in front, so every
        // object plays by itself.
        key: `${entry.track.prefix}/${entry.part}/${String(n + 1).padStart(5, "0")}.m4s`,
        init: event["init"] as boolean,
        pts: event["pts"] === null ? null : (event["pts"] as number) - MUXER_OFFSET_NS,
        duration: event["duration"] as number,
        bytes: event["bytes"] as number,
      });
      entry.dirty = true;
    } else if (event["event"] === "ended") {
      const id = event["id"] as string;
      this.note(`track ${id} ended: ${event["reason"]}`);
      const entry = this.live.get(id);
      // A pipeline that failed while its track is still live is started again as a new part.
      if (entry && String(event["reason"]).startsWith("error")) setTimeout(() => this.live.get(id) === entry && this.listen(entry), 500);
    } else if (event["event"] === "stats") {
      this.lastStats = event as never;
    } else if (event["event"] === "error") {
      this.note(`error: ${event["message"]}`);
    }
  }

  private listen(entry: Live) {
    entry.part++;
    const { id, kind, port, payloadType, prefix, endpoint } = entry.track;
    this.send({ cmd: "add", id, kind, port, payloadType, prefix: `${prefix}/${entry.part}`, ...(endpoint ? { endpoint } : {}) });
    // The pipeline needs a moment to open its socket; then start on a keyframe.
    setTimeout(() => entry.track.onListening(), 300);
  }

  add(track: RecorderTrack) {
    const entry: Live = { track, part: 0, pieces: [], dirty: false };
    this.live.set(track.id, entry);
    this.listen(entry);
  }

  remove(id: string) {
    const entry = this.live.get(id);
    if (!entry) return;
    this.send({ cmd: "remove", id });
    // Keep the entry a little longer so the last piece reaches the index.
    setTimeout(() => {
      void this.writeIndex(entry).then(() => this.live.get(id) === entry && this.live.delete(id));
    }, 3000);
  }

  private async writeIndex(entry: Live) {
    if (!entry.dirty) return;
    entry.dirty = false;
    const body = JSON.stringify({ track: entry.track.id, kind: entry.track.kind, pieces: entry.pieces });
    await this.putIndex(`${entry.track.prefix}/index.json`, Buffer.from(body)).catch((error) => {
      entry.dirty = true;
      console.error("recorder: index upload failed:", error);
    });
  }

  private async writeIndexes() {
    await Promise.all([...this.live.values()].map((entry) => this.writeIndex(entry)));
  }

  stop() {
    this.stopped = true;
    this.child?.kill("SIGKILL");
  }
}
