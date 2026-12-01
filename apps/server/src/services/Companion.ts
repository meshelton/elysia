/**
 * The proofs handed to the desktop companion: one-time codes for the link
 * the room page opens, and feed tokens for the calls that follow. The rules
 * are the plain functions in `../companion/codes.ts`; this service holds
 * what they need: the secret, the clock and the memory of used codes.
 */
import { COMPANION_CODE_SECONDS } from "@smash-clips/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  readCode,
  readFeedToken,
  signCode,
  signFeedToken,
  UsedCodes,
  type CodeClaims,
  type FeedClaims,
} from "../companion/codes.ts";

export interface CompanionShape {
  /** The site's origin, e.g. `https://clips.example.com`: where the companion sends its calls. */
  readonly site: string;
  /** A code for a link, good once and for `expiresInSeconds`. */
  readonly issueCode: (claims: CodeClaims) => Effect.Effect<{ readonly code: string; readonly expiresInSeconds: number }>;
  /**
   * Trade a code in. Undefined when it is not ours, is out of date or was
   * traded in before; otherwise it is used up from this moment.
   */
  readonly redeemCode: (code: string) => Effect.Effect<CodeClaims | undefined>;
  /** Hand a traded-in code back, when the feed could not be made and the companion should try again. */
  readonly releaseCode: (claims: CodeClaims) => Effect.Effect<void>;
  readonly issueFeedToken: (claims: FeedClaims) => Effect.Effect<string>;
  /** A feed token's claims, or undefined when it is not ours or is out of date. */
  readonly readFeedToken: (token: string) => Effect.Effect<FeedClaims | undefined>;
}

export class Companion extends Context.Service<Companion, CompanionShape>()("SmashClips.Companion") {}

export interface CompanionConfig {
  /** Signs codes and tokens. The server's auth secret. */
  readonly secret: string;
  /** The site's public address. Only its origin is used. */
  readonly baseUrl: string;
}

export const makeCompanion = (config: CompanionConfig): CompanionShape => {
  const used = new UsedCodes();
  return {
    site: new URL(config.baseUrl).origin,
    issueCode: (claims) =>
      Effect.map(Clock.currentTimeMillis, (now) => ({
        code: signCode(config.secret, claims, now, COMPANION_CODE_SECONDS),
        expiresInSeconds: COMPANION_CODE_SECONDS,
      })),
    redeemCode: (code) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const claims = readCode(config.secret, code, now);
        if (claims === undefined || !used.use(claims.nonce, claims.expiresAtMs, now)) return undefined;
        const { expiresAtMs: _, ...rest } = claims;
        return rest;
      }),
    releaseCode: (claims) => Effect.sync(() => used.release(claims.nonce)),
    issueFeedToken: (claims) => Effect.map(Clock.currentTimeMillis, (now) => signFeedToken(config.secret, claims, now)),
    readFeedToken: (token) => Effect.map(Clock.currentTimeMillis, (now) => readFeedToken(config.secret, token, now)),
  };
};

export const CompanionLive = (config: CompanionConfig): Layer.Layer<Companion> =>
  Layer.succeed(Companion, makeCompanion(config));
