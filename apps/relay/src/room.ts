// Who is in a room and what they publish, as plain data: no mediasoup, no
// sockets, no clock. Every change returns the notifications it causes, each
// with the one peer who must not get it (the peer who caused the change with a
// request of its own: the answer is its news). The service (relay.ts) owns the
// media and sends what these functions return.
import type { RelayNotification, RelayPeer, RelayRoomSnapshot, RelayTrack } from "@smash-clips/core";

export type PeerInfo = Pick<RelayPeer, "id" | "userId" | "name" | "kind">;

/** A notification for everyone in the room, except `except` when given. */
export type Broadcast = { readonly except?: string; readonly message: RelayNotification };

type Member = { info: PeerInfo; tracks: Map<string, RelayTrack> };

export class RoomModel {
  private members = new Map<string, Member>();
  private speakingNow: string[] = [];

  get size(): number {
    return this.members.size;
  }

  has(peerId: string): boolean {
    return this.members.has(peerId);
  }

  private view(member: Member): RelayPeer {
    return { ...member.info, tracks: [...member.tracks.values()] };
  }

  peers(): RelayPeer[] {
    return [...this.members.values()].map((member) => this.view(member));
  }

  snapshot(): RelayRoomSnapshot {
    return { peers: this.peers(), speaking: [...this.speakingNow] };
  }

  track(trackId: string): RelayTrack | undefined {
    for (const member of this.members.values()) {
      const track = member.tracks.get(trackId);
      if (track) return track;
    }
    return undefined;
  }

  /** A peer enters. Everyone else is told. A peer already there is left as it is. */
  join(info: PeerInfo): Broadcast[] {
    if (this.members.has(info.id)) return [];
    const member: Member = { info, tracks: new Map() };
    this.members.set(info.id, member);
    return [{ except: info.id, message: { type: "notification", event: "peerJoined", data: { peer: this.view(member) } } }];
  }

  /** A peer goes, with its tracks: one `peerLeft`, no `trackEnded` for each. Speaking is corrected first. */
  leave(peerId: string): Broadcast[] {
    if (!this.members.delete(peerId)) return [];
    const out: Broadcast[] = [];
    if (this.speakingNow.includes(peerId)) out.push(...this.setSpeaking(this.speakingNow.filter((id) => id !== peerId)));
    out.push({ except: peerId, message: { type: "notification", event: "peerLeft", data: { peerId } } });
    return out;
  }

  /**
   * A track starts. `byRequest` says the owner asked for it on its socket and
   * gets the track in the answer, so only the others are told.
   */
  addTrack(track: RelayTrack, byRequest: boolean): Broadcast[] {
    const member = this.members.get(track.peerId);
    if (!member || member.tracks.has(track.id)) return [];
    member.tracks.set(track.id, track);
    const message: RelayNotification = { type: "notification", event: "trackStarted", data: { track } };
    return [byRequest ? { except: track.peerId, message } : { message }];
  }

  /** A track ends while its peer stays. */
  removeTrack(trackId: string, byRequest: boolean): Broadcast[] {
    for (const member of this.members.values()) {
      const track = member.tracks.get(trackId);
      if (!track) continue;
      member.tracks.delete(trackId);
      const message: RelayNotification = { type: "notification", event: "trackEnded", data: { peerId: track.peerId, trackId: track.id } };
      return [byRequest ? { except: track.peerId, message } : { message }];
    }
    return [];
  }

  /** A track is switched off or on by its publisher. Nothing is said when nothing changed. */
  setPaused(trackId: string, paused: boolean): Broadcast[] {
    for (const member of this.members.values()) {
      const track = member.tracks.get(trackId);
      if (!track) continue;
      if (track.paused === paused) return [];
      member.tracks.set(trackId, { ...track, paused });
      return [{ except: track.peerId, message: { type: "notification", event: "trackPaused", data: { trackId: track.id, paused } } }];
    }
    return [];
  }

  /** The whole list of who is speaking. Peers that are not in the room are left out; nothing is said when the list is the same. */
  setSpeaking(peerIds: readonly string[]): Broadcast[] {
    const next = [...new Set(peerIds)].filter((id) => this.members.has(id)).sort();
    if (next.length === this.speakingNow.length && next.every((id, i) => id === this.speakingNow[i])) return [];
    this.speakingNow = next;
    return [{ message: { type: "notification", event: "speaking", data: { peerIds: next } } }];
  }
}

/**
 * A connection's life, for the sweep that runs once a second: when its socket
 * was last heard from, and since when it has had none.
 */
export type Liveness = { readonly id: string; readonly lastHeardAtMs: number; readonly detachedAtMs: number | undefined; readonly hasSocket: boolean };

/**
 * What the sweep must do now: sockets that have been silent for three pings
 * are treated as dropped, and peers whose socket dropped more than the grace
 * time ago are given up.
 */
export const overdue = (
  peers: readonly Liveness[],
  nowMs: number,
  limits: { readonly silentMs: number; readonly graceMs: number },
): { readonly silent: string[]; readonly lost: string[] } => ({
  silent: peers.filter((p) => p.hasSocket && nowMs - p.lastHeardAtMs > limits.silentMs).map((p) => p.id),
  lost: peers.filter((p) => !p.hasSocket && p.detachedAtMs !== undefined && nowMs - p.detachedAtMs >= limits.graceMs).map((p) => p.id),
});
