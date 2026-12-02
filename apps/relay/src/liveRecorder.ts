// Drives the live recorder (recorder/recorder.py): one GStreamer process for the
// whole relay, a pipeline per track. This side starts the process, restarts it
// when it dies, tells it which tracks to record, uploads each file it closes
// and keeps each track's index of pieces in the bucket. Media never passes
// through here on its way in: mediasoup sends each track's RTP straight to the
// recorder over a local UDP port. On its way out, each finished piece is read
// from the spool directory once and put in the bucket.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { Id } from "@smash-clips/core";
import { initOf, LiveIndexBook } from "./liveIndex.ts";
import type { Storage } from "./s3.ts";

export type RecorderTrack = {
  id: Id;
  room: string;
  kind: "audio" | "video";
  /** The local UDP port mediasoup sends this track's RTP to (RTCP on the next). */
  port: number;
  payloadType: number;
  /** Called after the recorder (re)started listening, to resume the copy and ask for a keyframe. */
  onListening: () => void;
};

type Live = {
  track: RecorderTrack;
  part: number;
  book: LiveIndexBook;
  /** Writes of this track's index, one after the other. */
  indexing: Promise<void>;
  /** Uploads of this track, one after the other. */
  uploads: Promise<void>;
  removing: boolean;
  /** Resolves when the recorder says the pipeline has finished. */
  ended?: () => void;
};

export type RecorderState = "running" | "restarting" | "off";

const UPLOAD_TRIES = 5;
const INDEX_EVERY_MS = 2000;

export class LiveRecorder {
  private child: ChildProcess | undefined;
  private live = new Map<string, Live>();
  private stopped = false;
  private ready = false;
  private indexTimer: NodeJS.Timeout;
  /** For health, the measurements and the tests. */
  pid: number | undefined;
  restarts = 0;
  failedUploads = 0;
  uploadedPieces = 0;
  lastStats: { threads: number; rssKb: number; tracks: number } | undefined;

  private readonly command: string[];
  private readonly spoolDir: string;
  private readonly storage: Storage;

  constructor(command: string[], spoolDir: string, storage: Storage) {
    this.command = command;
    this.spoolDir = spoolDir;
    this.storage = storage;
    this.indexTimer = setInterval(() => void this.writeIndexes(), INDEX_EVERY_MS);
    this.indexTimer.unref();
  }

  get state(): RecorderState {
    return this.ready ? "running" : "restarting";
  }

  /** Empties the spool (a relay that died left files behind) and starts the process. */
  async start() {
    await mkdir(this.spoolDir, { recursive: true });
    for (const name of await readdir(this.spoolDir)) await rm(`${this.spoolDir}/${name}`, { recursive: true, force: true });
    this.launch();
  }

  private launch() {
    const [program, ...args] = this.command;
    const child = spawn(program!, args, { stdio: ["pipe", "pipe", "inherit"] });
    this.child = child;
    this.pid = child.pid;
    createInterface({ input: child.stdout! }).on("line", (line) => this.onEvent(line));
    child.stdin!.on("error", () => {}); // a dead recorder's pipe; its exit is handled below
    child.on("error", (error) => console.error(`recorder: could not start: ${error.message}`));
    child.on("close", (code, signal) => {
      if (this.child !== child) return;
      this.ready = false;
      this.pid = undefined;
      if (this.stopped) return;
      console.error(`recorder: exited (${signal ?? code}); restarting`);
      this.restarts++;
      setTimeout(() => !this.stopped && this.launch(), 200);
    });
  }

  private send(command: object) {
    if (this.child?.stdin?.writable) this.child.stdin.write(JSON.stringify(command) + "\n");
  }

  private onEvent(line: string) {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    const id = typeof event["id"] === "string" ? event["id"] : "";
    if (event["event"] === "ready") {
      this.ready = true;
      console.log(`recorder: ready (pid ${this.pid})`);
      // After a restart every live track starts a new part.
      for (const entry of this.live.values()) if (!entry.removing) this.listen(entry);
      // A track that was being finished when the recorder died has nothing more to say.
      for (const entry of this.live.values()) if (entry.removing) entry.ended?.();
    } else if (event["event"] === "piece") {
      const entry = this.live.get(id);
      const path = event["path"];
      if (!entry || typeof path !== "string") return;
      // The part is in the path (<spool>/<room>/<track>/<part>/<n>.m4s): a file of an earlier part can be reported late.
      const part = Number(path.split("/").at(-2));
      const file = { part, n: event["n"] as number, pts: event["pts"] as number | null, duration: event["duration"] as number };
      entry.uploads = entry.uploads.then(() => this.upload(entry, path, file));
    } else if (event["event"] === "ended") {
      const entry = this.live.get(id);
      const reason = String(event["reason"]);
      if (!entry) return;
      if (entry.removing) entry.ended?.();
      // A pipeline that failed while its track is still live is started again as a new part.
      else if (reason.startsWith("error")) {
        console.error(`recorder: track ${id} part ${entry.part} stopped: ${reason}`);
        setTimeout(() => this.live.get(id) === entry && !entry.removing && this.ready && this.listen(entry), 500);
      }
    } else if (event["event"] === "stats") {
      this.lastStats = { threads: event["threads"] as number, rssKb: event["rssKb"] as number, tracks: event["tracks"] as number };
    } else if (event["event"] === "error") {
      console.error(`recorder: ${String(event["message"])}`);
    }
  }

  private directory(entry: Live): string {
    return `${this.spoolDir}/${entry.track.room}/${entry.track.id}/${entry.part}`;
  }

  private listen(entry: Live) {
    entry.part++;
    const { id, kind, port, payloadType } = entry.track;
    this.send({ cmd: "add", id, kind, port, payloadType, dir: this.directory(entry) });
    // The pipeline needs a moment to open its socket; then start on a keyframe.
    setTimeout(() => this.live.get(id) === entry && !entry.removing && entry.track.onListening(), 300);
  }

  /** Puts one closed file in the bucket (and, for a part's first file, its init boxes), then deletes it. */
  private async upload(entry: Live, path: string, file: { part: number; n: number; pts: number | null; duration: number }) {
    try {
      const body = await readFile(path);
      if (file.n === 0) {
        const init = initOf(body);
        await this.put(entry.book.initKey(file.part), init);
        entry.book.addInit(file.part, init.length);
      }
      await this.put(entry.book.pieceKey(file.part, file.n), body);
      entry.book.add({ ...file, bytes: body.length });
      this.uploadedPieces++;
    } catch (error) {
      // The piece is lost to the live reader; the packet log still has its packets.
      this.failedUploads++;
      console.error(`recorder: gave up on a piece of track ${entry.track.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    await rm(path, { force: true });
  }

  private async put(key: string, body: Uint8Array) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.storage.put(key, body);
      } catch (error) {
        if (attempt >= UPLOAD_TRIES) throw error;
        await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
      }
    }
  }

  add(track: RecorderTrack) {
    const entry: Live = { track, part: 0, book: new LiveIndexBook(track.room, track.id, track.kind), uploads: Promise.resolve(), indexing: Promise.resolve(), removing: false };
    this.live.set(track.id, entry);
    if (this.ready) this.listen(entry);
  }

  /**
   * Finishes a track: the pipeline writes its last piece, the uploads run out,
   * the index is written a last time. Resolves when all of that is in the
   * bucket, or after `waitMs` if the recorder does not answer.
   */
  async remove(id: string, waitMs = 5000): Promise<void> {
    const entry = this.live.get(id);
    if (!entry || entry.removing) return;
    entry.removing = true;
    if (this.ready) {
      const ended = new Promise<void>((resolve) => (entry.ended = resolve));
      this.send({ cmd: "remove", id });
      await Promise.race([ended, new Promise((r) => setTimeout(r, waitMs))]);
    }
    await entry.uploads;
    await this.writeIndex(entry);
    this.live.delete(id);
    await rm(`${this.spoolDir}/${entry.track.room}/${entry.track.id}`, { recursive: true, force: true });
  }

  /**
   * Puts what the bucket's index lacks. Only the index's newest file as a
   * rule (and once, the one before it, with its last pieces): what is written
   * here does not grow with the night. One write of a track at a time, so an
   * older version of a file can never land on a newer one.
   */
  private writeIndex(entry: Live): Promise<void> {
    entry.indexing = entry.indexing.then(async () => {
      for (const write of entry.book.pending()) {
        await this.storage.put(write.key, write.body).then(
          () => entry.book.wrote(write),
          (error) => console.error(`recorder: index upload failed: ${error instanceof Error ? error.message : String(error)}`),
        );
      }
    });
    return entry.indexing;
  }

  private async writeIndexes() {
    await Promise.all([...this.live.values()].map((entry) => this.writeIndex(entry)));
  }

  /** Finishes every track (bounded by `waitMs`) and stops the process. */
  async stop(waitMs = 4000) {
    this.stopped = true;
    clearInterval(this.indexTimer);
    await Promise.all([...this.live.keys()].map((id) => this.remove(id, waitMs)));
    this.child?.kill("SIGKILL");
  }
}
