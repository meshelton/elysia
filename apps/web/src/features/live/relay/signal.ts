/**
 * The page's side of the relay's signalling (`packages/core/src/relay.ts`,
 * "The page's signalling"): one WebSocket, requests with ids and their
 * answers, notifications, pings, and taking the peer over again with the
 * resume key when the socket drops.
 *
 * Nothing here knows about WebRTC or the page. The socket is passed in, so
 * tests drive this with a socket of their own and fake timers.
 */
import {
  RELAY_PEER_GRACE_SECONDS,
  RELAY_PING_SECONDS,
  RELAY_PROTOCOL_VERSION,
  type RelayErrorCode,
  type RelayMethod,
  RelayMethods,
  type RelayNotification,
  type RelayRequestData,
  type RelayResult,
  RelayServerMessage,
} from "@smash-clips/core";
import * as Schema from "effect/Schema";
import type { EndReason } from "../room.ts";

/** What the signalling needs from a WebSocket. */
export interface SignalSocket {
  send(text: string): void;
  close(): void;
}

export interface SocketHandlers {
  open(): void;
  message(text: string): void;
  /** The socket is gone, for whatever reason. Called at most once. */
  close(): void;
}

/** Opens a socket to `url`. The handlers are called as things happen to it. */
export type OpenSocket = (url: string, handlers: SocketHandlers) => SignalSocket;

/**
 * Why a request failed: one of the relay's own codes, or one of ours.
 * - `timeout`: no answer came in time.
 * - `dropped`: the socket went away before the answer came. The request may or may not have been carried out.
 * - `closed`: we are not in the room (never joined, or the stay has ended).
 */
export type SignalErrorCode = RelayErrorCode | "timeout" | "dropped" | "closed";

export class SignalError extends Error {
  override readonly name = "SignalError";
  constructor(
    readonly code: SignalErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** The code of a failed request, or undefined for any other error. */
export const signalErrorCode = (error: unknown): SignalErrorCode | undefined =>
  error instanceof SignalError ? error.code : undefined;

export type JoinAnswer = RelayResult<"join">;
/** Every notification except `ended`, which the signalling handles itself. */
export type RoomNotification = Exclude<RelayNotification, { event: "ended" }>;

export interface SignalTimings {
  /** How long to wait for an answer. */
  readonly requestMs: number;
  /** How often to ping. A socket silent for three times this is treated as dropped. */
  readonly pingMs: number;
  /** How long the relay keeps a peer whose socket dropped. */
  readonly graceMs: number;
  /** The wait before the first try at a new socket; it doubles up to `retryLongestMs`. */
  readonly retryFirstMs: number;
  readonly retryLongestMs: number;
  /** How long to wait for the relay's answer to `leave` before going anyway. */
  readonly leaveMs: number;
}

export const SIGNAL_TIMINGS: SignalTimings = {
  requestMs: 10_000,
  pingMs: RELAY_PING_SECONDS * 1000,
  graceMs: RELAY_PEER_GRACE_SECONDS * 1000,
  retryFirstMs: 250,
  retryLongestMs: 2000,
  leaveMs: 2000,
};

/**
 * How long past the relay's grace time the page keeps trying. The relay
 * starts counting when it notices the drop, which can be later than we do,
 * so stopping exactly at the grace time could give up on a peer that is
 * still there. Trying a little longer costs nothing: once the peer is gone
 * the relay says so (`unauthorized`) and we stop at once.
 */
const GRACE_MARGIN_MS = 5000;

export interface SignalOptions {
  readonly url: string;
  readonly openSocket: OpenSocket;
  /** Something changed in the room. Only called while we are in it. */
  readonly onNotification: (notification: RoomNotification) => void;
  /** The socket dropped and a new one is being tried. */
  readonly onReconnecting: () => void;
  /** A new socket took the peer over. The answer carries the room as it is now. */
  readonly onResumed: (answer: JoinAnswer) => void;
  /** Our stay is over. Called once, and nothing is called after it. */
  readonly onEnded: (reason: EndReason) => void;
  readonly timings?: Partial<SignalTimings>;
  readonly now?: () => number;
}

interface Pending {
  readonly method: RelayMethod;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: SignalError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

type Status =
  /** Before `join`, or after a `join` that failed. */
  | "idle"
  | "joining"
  | "open"
  /** The socket dropped; trying to take the peer over on a new one. */
  | "reconnecting"
  | "ended";

const decodeMessage = Schema.decodeUnknownOption(RelayServerMessage);

/** An answer's `data`, read with its method's own schema. */
const decodeResult = (method: RelayMethod, data: unknown) =>
  Schema.decodeUnknownOption(RelayMethods[method].result as Schema.ConstraintDecoder<unknown>)(data);

/** A resume that was refused for one of these will never work: the peer is gone. */
const RESUME_IS_OVER: ReadonlyArray<SignalErrorCode> = ["unauthorized", "expired", "version", "forbidden", "not-found"];

export class RelaySignal {
  private status: Status = "idle";
  private socket: SignalSocket | undefined;
  /** Goes up with every socket, so a late event from an old one is ignored. */
  private generation = 0;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  /** Requests made while reconnecting, waiting for the new socket. */
  private waiting: Array<{ readonly go: () => void; readonly fail: (error: SignalError) => void }> = [];
  private resumeKey: string | undefined;
  private lastHeardAt = 0;
  private droppedAt = 0;
  private retryMs = 0;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Rejects the `join` in progress, if there is one. */
  private failJoin: ((error: SignalError) => void) | undefined;
  private readonly timings: SignalTimings;
  private readonly now: () => number;

  constructor(private readonly options: SignalOptions) {
    this.timings = { ...SIGNAL_TIMINGS, ...options.timings };
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Open the socket and enter the room with a page token from the API.
   * Rejects with a `SignalError` when the relay refuses or cannot be reached.
   */
  join(token: string): Promise<JoinAnswer> {
    if (this.status !== "idle") return Promise.reject(new SignalError("not-joined", "join was already called"));
    this.status = "joining";
    return new Promise<JoinAnswer>((resolve, reject) => {
      let settled = false;
      const fail = (error: SignalError) => {
        if (settled) return;
        settled = true;
        clearTimeout(tooLong);
        this.failJoin = undefined;
        // Unless our stay was ended meanwhile (`leave` during the join), the next `join` may try again.
        if (this.status === "joining") {
          this.status = "idle";
          this.closeSocket();
        }
        reject(error);
      };
      this.failJoin = fail;
      this.open({
        open: () => {
          this.send("join", { version: RELAY_PROTOCOL_VERSION, token }).then((answer) => {
            if (settled) return;
            settled = true;
            clearTimeout(tooLong);
            this.failJoin = undefined;
            this.entered(answer);
            resolve(answer);
          }, fail);
        },
        close: () => fail(new SignalError("dropped", "the relay could not be reached")),
      });
      // A socket that never opens (a firewall that swallows packets) must not hang the join.
      const tooLong = setTimeout(
        () => fail(new SignalError("timeout", "the relay did not answer")),
        this.timings.requestMs,
      );
    });
  }

  /**
   * Send a request and wait for its answer. While a dropped socket is being
   * replaced the request waits for the new one. Rejects with a `SignalError`.
   */
  request<M extends RelayMethod>(method: M, data: RelayRequestData<M>): Promise<RelayResult<M>> {
    if (this.status === "open") return this.send(method, data);
    if (this.status === "reconnecting") {
      return new Promise<RelayResult<M>>((resolve, reject) => {
        this.waiting.push({ go: () => this.send(method, data).then(resolve, reject), fail: reject });
      });
    }
    return Promise.reject(new SignalError("closed", "not in the room"));
  }

  /** Leave the room. Resolves once our stay has ended, which it always does. */
  async leave(): Promise<void> {
    if (this.status === "ended") return;
    if (this.status === "open") {
      // The relay drops the peer when it reads this; its answer is a courtesy.
      await this.send("leave", {}, this.timings.leaveMs).catch(() => {});
    }
    this.finish("left");
  }

  /**
   * Tell the relay we are going, without waiting: for a page that is being
   * closed, where nothing after this line is sure to run. Without it the
   * relay would hold our place for the grace time, as for a dropped socket.
   */
  leaveNow(): void {
    if (this.status === "open") {
      try {
        this.socket?.send(JSON.stringify({ type: "request", id: this.nextId++, method: "leave", data: {} }));
      } catch {
        // The socket is already gone.
      }
    }
    this.finish("left");
  }

  // ---- Sockets -------------------------------------------------------------------

  private open(handlers: { open: () => void; close: () => void }): number {
    const generation = ++this.generation;
    const mine = () => generation === this.generation;
    this.lastHeardAt = this.now();
    this.socket = this.options.openSocket(this.options.url, {
      open: () => {
        if (mine()) handlers.open();
      },
      message: (text) => {
        if (mine()) this.received(text);
      },
      close: () => {
        if (!mine()) return;
        this.socket = undefined;
        this.failPending(new SignalError("dropped", "the connection to the relay dropped"));
        // Once we are in the room, a socket that closes has dropped.
        if (this.status === "open") this.dropped();
        else handlers.close();
      },
    });
    return generation;
  }

  private closeSocket(): void {
    // Whatever the old socket still says is not for us.
    this.generation += 1;
    const socket = this.socket;
    this.socket = undefined;
    try {
      socket?.close();
    } catch {
      // Closing a socket that never opened can throw in some browsers.
    }
  }

  private send<M extends RelayMethod>(
    method: M,
    data: RelayRequestData<M>,
    timeoutMs = this.timings.requestMs,
  ): Promise<RelayResult<M>> {
    return new Promise<RelayResult<M>>((resolve, reject) => {
      const socket = this.socket;
      if (socket === undefined) return reject(new SignalError("dropped", "the connection to the relay dropped"));
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new SignalError("timeout", `the relay did not answer ${method}`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject, timer });
      try {
        socket.send(JSON.stringify({ type: "request", id, method, data }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new SignalError("dropped", "the connection to the relay dropped"));
      }
    });
  }

  private failPending(error: SignalError): void {
    const failed = [...this.pending.values()];
    this.pending.clear();
    for (const request of failed) {
      clearTimeout(request.timer);
      request.reject(error);
    }
  }

  /** One message from the relay. Anything that is not a message we know is dropped, as the contract says. */
  private received(text: string): void {
    this.lastHeardAt = this.now();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return;
    }
    const decoded = decodeMessage(json);
    if (decoded._tag === "None") return;
    const message = decoded.value;

    if (message.type === "response") {
      const request = this.pending.get(message.id);
      // An answer to nothing we asked, or to something we stopped waiting for.
      if (request === undefined) return;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if (!message.ok) return request.reject(new SignalError(message.error.code, message.error.message));
      const result = decodeResult(request.method, message.data);
      if (result._tag === "None") {
        return request.reject(new SignalError("invalid", `the relay's answer to ${request.method} could not be read`));
      }
      return request.resolve(result.value);
    }

    if (message.event === "ended") return this.finish(message.data.reason);
    // Before the join is answered there is no room to change: the answer's snapshot has it all.
    if (this.status === "open") this.options.onNotification(message);
  }

  // ---- In the room ------------------------------------------------------------------

  private entered(answer: JoinAnswer): void {
    this.status = "open";
    this.resumeKey = answer.resume;
    this.lastHeardAt = this.now();
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => this.ping(), this.timings.pingMs);
  }

  private ping(): void {
    if (this.status !== "open") return;
    if (this.now() - this.lastHeardAt >= 3 * this.timings.pingMs) {
      // Silent for too long: the socket is dead even if the browser has not noticed.
      this.closeSocket();
      this.failPending(new SignalError("dropped", "the connection to the relay dropped"));
      this.dropped();
      return;
    }
    this.send("ping", {}).catch(() => {});
  }

  private dropped(): void {
    if (this.status !== "open") return;
    this.status = "reconnecting";
    clearInterval(this.pingTimer);
    this.droppedAt = this.now();
    this.retryMs = this.timings.retryFirstMs;
    this.options.onReconnecting();
    this.retrySoon();
  }

  private retrySoon(): void {
    clearTimeout(this.retryTimer);
    // Never wait past the moment of giving up: that is when the page should say the room is lost.
    const left = this.droppedAt + this.timings.graceMs + GRACE_MARGIN_MS - this.now();
    this.retryTimer = setTimeout(() => this.resume(), Math.max(0, Math.min(this.retryMs, left)));
    this.retryMs = Math.min(this.timings.retryLongestMs, this.retryMs * 2);
  }

  /** One try at taking the peer over on a new socket. */
  private resume(): void {
    if (this.status !== "reconnecting") return;
    const key = this.resumeKey;
    if (key === undefined || this.now() - this.droppedAt >= this.timings.graceMs + GRACE_MARGIN_MS) {
      return this.finish("lost");
    }
    let settled = false;
    const again = () => {
      if (settled || this.status !== "reconnecting") return;
      settled = true;
      clearTimeout(giveUp);
      this.closeSocket();
      this.retrySoon();
    };
    const generation = this.open({
      open: () => {
        this.send("join", { version: RELAY_PROTOCOL_VERSION, resume: key }).then(
          (answer) => {
            if (settled || this.status !== "reconnecting" || generation !== this.generation) return;
            settled = true;
            clearTimeout(giveUp);
            this.entered(answer);
            this.options.onResumed(answer);
            const waiting = this.waiting;
            this.waiting = [];
            for (const request of waiting) request.go();
          },
          (error: SignalError) => {
            if (settled || this.status !== "reconnecting") return;
            // The room was closed while we were away: the night was stopped.
            if (error.code === "no-room") return this.finish("closed");
            if (RESUME_IS_OVER.includes(error.code)) return this.finish("lost");
            again();
          },
        );
      },
      close: again,
    });
    // One try may not take the whole grace time.
    const giveUp = setTimeout(again, Math.min(this.timings.requestMs, this.timings.graceMs / 3));
  }

  private finish(reason: EndReason): void {
    if (this.status === "ended") return;
    const wasIn = this.status === "open" || this.status === "reconnecting";
    this.status = "ended";
    clearInterval(this.pingTimer);
    clearTimeout(this.retryTimer);
    this.closeSocket();
    const closed = new SignalError("closed", "not in the room");
    this.failPending(closed);
    const waiting = this.waiting;
    this.waiting = [];
    for (const request of waiting) request.fail(closed);
    this.failJoin?.(closed);
    this.resumeKey = undefined;
    if (wasIn) this.options.onEnded(reason);
  }
}
