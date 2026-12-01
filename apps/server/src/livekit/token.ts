import { AccessToken } from "livekit-server-sdk";

export interface LiveKitKeys {
  apiKey: string;
  apiSecret: string;
}

export interface RoomTokenRequest {
  /** Stable id of the person. Recorded files are filed under it. */
  identity: string;
  /** Display name. */
  name?: string;
  room: string;
}

/** Characters that are safe in a bucket path segment. */
const SAFE = /^[A-Za-z0-9_-]{1,64}$/;

/** A reason the request cannot be granted, or undefined when it is fine. */
export const invalidTokenRequest = (request: Partial<RoomTokenRequest>): string | undefined => {
  if (!request.identity || !SAFE.test(request.identity)) return "identity must be 1-64 letters, digits, _ or -";
  if (!request.room || !SAFE.test(request.room)) return "room must be 1-64 letters, digits, _ or -";
  if (request.name !== undefined && request.name.length > 64) return "name is too long";
  return undefined;
};

/** A signed token that lets one person join one room and publish. */
export const roomToken = (keys: LiveKitKeys, request: RoomTokenRequest): Promise<string> => {
  const token = new AccessToken(keys.apiKey, keys.apiSecret, {
    identity: request.identity,
    name: request.name ?? request.identity,
    // Longer than the longest night.
    ttl: "8h",
  });
  token.addGrant({ room: request.room, roomJoin: true, canPublish: true, canSubscribe: true });
  return token.toJwt();
};
