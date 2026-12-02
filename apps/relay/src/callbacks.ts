// The relay's callbacks to the API: each is sent until the API acknowledges
// it, with the contract's waits between tries (`relayCallbackDelayMs`) and its
// reading of the answer (`relayCallbackOutcome`). They wait in memory only;
// the contract says what covers for the ones a dying relay takes with it.
import {
  RELAY_CALLBACK_PATH,
  RELAY_CALLBACK_TIMEOUT_SECONDS,
  RELAY_SIGNATURE_HEADER,
  type RelayCallback,
  relayCallbackDelayMs,
  relayCallbackOutcome,
  signRelayRequest,
} from "@smash-clips/core";

/** Sends one callback once. Answers the HTTP status, or undefined when there was no answer. */
export type SendCallback = (callback: RelayCallback) => Promise<number | undefined>;

type Waiting = { callback: RelayCallback; attempts: number; timer: NodeJS.Timeout | undefined; sending: boolean };

export class CallbackQueue {
  private waiting = new Map<string, Waiting>();
  /** For the tests and the debug page. */
  acknowledged = 0;
  dropped = 0;
  retries = 0;

  private readonly send: SendCallback;
  private readonly complain: (message: string) => void;

  constructor(send: SendCallback, complain: (message: string) => void = (message) => console.error(message)) {
    this.send = send;
    this.complain = complain;
  }

  get pending(): number {
    return this.waiting.size;
  }

  /**
   * Queues a callback and tries it at once. A callback with the id of one
   * still waiting replaces its body (the same fact, told again) and keeps
   * its place.
   */
  push(callback: RelayCallback) {
    const existing = this.waiting.get(callback.id);
    if (existing) {
      existing.callback = callback;
      return;
    }
    const entry: Waiting = { callback, attempts: 0, timer: undefined, sending: false };
    this.waiting.set(callback.id, entry);
    void this.attempt(entry);
  }

  private async attempt(entry: Waiting) {
    entry.timer = undefined;
    entry.sending = true;
    const sent = entry.callback;
    let status: number | undefined;
    try {
      status = await this.send(sent);
    } catch {
      status = undefined;
    }
    entry.sending = false;
    if (this.waiting.get(sent.id) !== entry) return; // given up meanwhile
    const outcome = relayCallbackOutcome(status);
    if (outcome === "acknowledged") {
      // A newer body arrived while this one was on its way: that one is not acknowledged yet.
      if (entry.callback !== sent) return void this.attempt(entry);
      this.waiting.delete(sent.id);
      this.acknowledged++;
      return;
    }
    if (outcome === "drop") {
      this.waiting.delete(sent.id);
      this.dropped++;
      this.complain(`callback ${sent.id} (${sent.event}) was refused by the API with ${status} and is dropped: the API cannot read it`);
      return;
    }
    entry.attempts++;
    this.retries++;
    if (entry.attempts === 1 || entry.attempts % 10 === 0) {
      this.complain(`callback ${sent.id} (${sent.event}) not acknowledged (${status ?? "no answer"}), try ${entry.attempts}; trying again`);
    }
    entry.timer = setTimeout(() => void this.attempt(entry), relayCallbackDelayMs(entry.attempts));
  }

  /** Forgets everything that is waiting (the process is ending). */
  stop() {
    for (const entry of this.waiting.values()) clearTimeout(entry.timer);
    this.waiting.clear();
  }
}

/** The real sender: a signed POST to the API, with the contract's time limit. Never throws. */
export const httpCallbackSender =
  (apiUrl: string, secret: string): SendCallback =>
  async (callback) => {
    const body = JSON.stringify(callback);
    try {
      const signature = await signRelayRequest(secret, { direction: "callback", method: "POST", path: RELAY_CALLBACK_PATH, body }, Date.now());
      const response = await fetch(`${apiUrl}${RELAY_CALLBACK_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", [RELAY_SIGNATURE_HEADER]: signature },
        body,
        signal: AbortSignal.timeout(RELAY_CALLBACK_TIMEOUT_SECONDS * 1000),
      });
      await response.arrayBuffer().catch(() => {});
      return response.status;
    } catch {
      return undefined;
    }
  };
