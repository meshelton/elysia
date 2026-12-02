/**
 * The two proofs the desktop companion carries (`packages/core/src/companion.ts`).
 *
 * - A **code** is in the link the room page opens. It says whose feed this
 *   is, what it is called and which room it goes to, and it can be traded in
 *   once, within a few minutes.
 * - A **feed token** is what the code is traded for. It names the feed as
 *   the media server knows it (LiveKit's ingress, or the relay's feed id),
 *   and is sent with every later call about that feed.
 *
 * Both are stateless: the claims as JSON, then an HMAC-SHA256 over them with
 * the server's secret, `<claims>.<signature>` in base64url. Nothing is
 * stored, so any API process can check them. The one thing that needs
 * memory is "once": the nonces of codes already traded in are kept until
 * the code would have run out anyway (`UsedCodes`). That memory is the
 * process's own, so a code can be traded in a second time after a restart,
 * within its few minutes. A second ingress for the same person is all that
 * would come of it.
 *
 * Everything here is a plain function of its arguments, the time included.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** What a code says. */
export interface CodeClaims {
  readonly userId: string;
  /** The owner's name, as the room and the companion show it. */
  readonly userName: string;
  readonly label: string;
  readonly room: string;
  /** Random, and different for every code: what "once" is checked against. */
  readonly nonce: string;
}

/**
 * What a feed token says: the room, the owner, and the feed as the media
 * server that made it knows it. Exactly one of the two is there: LiveKit's
 * id for the feed's ingress, or the feed id inside the relay's WHIP token
 * (the feed's peer there is `feed:<userId>:<feedId>`, `relayPeerId`).
 */
export interface FeedClaims {
  readonly ingressId?: string;
  readonly feedId?: string;
  readonly room: string;
  readonly userId: string;
}

/** A feed token outlives the longest night; the night ending is what really ends it. */
export const FEED_TOKEN_SECONDS = 24 * 60 * 60;

/** The two kinds are signed differently, so one can never pass as the other. */
type Purpose = "code" | "feed";

const signature = (secret: string, purpose: Purpose, body: string): Buffer =>
  createHmac("sha256", secret).update(`smash-clips/companion/${purpose}/${body}`).digest();

const sign = (secret: string, purpose: Purpose, claims: object, expiresAtMs: number): string => {
  const body = Buffer.from(JSON.stringify({ ...claims, exp: Math.floor(expiresAtMs / 1000) })).toString("base64url");
  return `${body}.${signature(secret, purpose, body).toString("base64url")}`;
};

/** The claims of a token whose signature is ours and whose time has not run out, else undefined. */
const read = (secret: string, purpose: Purpose, token: string, nowMs: number): Record<string, unknown> | undefined => {
  const dot = token.indexOf(".");
  if (dot <= 0) return undefined;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1), "base64url");
  const expected = signature(secret, purpose, body);
  // Compared in constant time, so the answer's timing says nothing about how close a guess was.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (typeof claims !== "object" || claims === null) return undefined;
    const record = claims as Record<string, unknown>;
    if (typeof record.exp !== "number" || record.exp * 1000 <= nowMs) return undefined;
    return record;
  } catch {
    return undefined;
  }
};

const strings = <K extends string>(record: Record<string, unknown>, keys: ReadonlyArray<K>): Record<K, string> | undefined => {
  const out = {} as Record<K, string>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value !== "string" || value === "") return undefined;
    out[key] = value;
  }
  return out;
};

export const signCode = (secret: string, claims: CodeClaims, nowMs: number, lifeSeconds: number): string =>
  sign(secret, "code", claims, nowMs + lifeSeconds * 1000);

/** A code's claims and when it runs out, or undefined for one that is not ours or is out of date. */
export const readCode = (
  secret: string,
  code: string,
  nowMs: number,
): (CodeClaims & { readonly expiresAtMs: number }) | undefined => {
  const record = read(secret, "code", code, nowMs);
  const claims = record && strings(record, ["userId", "userName", "label", "room", "nonce"]);
  return claims === undefined ? undefined : { ...claims, expiresAtMs: (record!.exp as number) * 1000 };
};

export const signFeedToken = (secret: string, claims: FeedClaims, nowMs: number): string =>
  sign(secret, "feed", claims, nowMs + FEED_TOKEN_SECONDS * 1000);

export const readFeedToken = (secret: string, token: string, nowMs: number): FeedClaims | undefined => {
  const record = read(secret, "feed", token, nowMs);
  const who = record && strings(record, ["room", "userId"]);
  if (who === undefined) return undefined;
  // A token names its feed one way or the other, never both and never neither.
  const ingress = strings(record!, ["ingressId"]);
  const relay = strings(record!, ["feedId"]);
  if ((ingress === undefined) === (relay === undefined)) return undefined;
  return { ...(ingress ?? relay!), ...who };
};

/** The token in an `Authorization: Bearer <token>` header, or undefined. */
export const bearerToken = (authorization: string | undefined): string | undefined => {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? "");
  return match?.[1];
};

/**
 * The codes already traded in, by nonce, each remembered until its code
 * would have run out. In memory only (see the top of the file).
 */
export class UsedCodes {
  private readonly used = new Map<string, number>();

  /** Marks a code as used. False when it already was: the second trade-in is refused. */
  use(nonce: string, expiresAtMs: number, nowMs: number): boolean {
    for (const [known, until] of this.used) if (until <= nowMs) this.used.delete(known);
    if (this.used.has(nonce)) return false;
    this.used.set(nonce, expiresAtMs);
    return true;
  }

  /** Hands a code back, when the trade-in failed for a reason that was not the code's. */
  release(nonce: string): void {
    this.used.delete(nonce);
  }
}

/**
 * Whether the night a feed belongs to is still on. The session is the
 * record once there is one; before anyone has published there is only the
 * room, and a room that is open is a night that is on.
 */
export const feedState = (facts: {
  /** The status of the session whose id is the room's name, or undefined when there is none. */
  readonly sessionStatus: "recording" | "assembling" | "ready" | undefined;
  readonly roomOpen: boolean;
}): "live" | "ended" => {
  if (facts.sessionStatus !== undefined) return facts.sessionStatus === "recording" ? "live" : "ended";
  return facts.roomOpen ? "live" : "ended";
};
