import type { FirewallRule } from "./digitalocean/index.ts";

export interface FirewallOptions {
  /** The VPC's range. Everything between the two servers is allowed. */
  vpcRange: string;
  /** Who may reach port 22. */
  sshFrom: string[];
  factorio?: boolean;
}

/**
 * Inbound rules per server, from DESIGN.md "Firewall and ports".
 *
 * Three additions to that list, all in docs/DECISIONS.md (D7):
 * - port 22, because Alchemy drives Docker on each server over SSH;
 * - all traffic inside the VPC, which carries the swarm, Postgres and
 *   cluster traffic the design keeps on the private network;
 * - 7885/UDP on the media server, which LiveKit Ingress needs for WHIP.
 */
export const inboundRules = (role: "app" | "media", options: FirewallOptions): FirewallRule[] => {
  const shared: FirewallRule[] = [
    { protocol: "tcp", ports: "22", addresses: options.sshFrom },
    { protocol: "tcp", ports: "all", addresses: [options.vpcRange] },
    { protocol: "udp", ports: "all", addresses: [options.vpcRange] },
    { protocol: "tcp", ports: "80" },
    { protocol: "tcp", ports: "443" },
  ];
  if (role === "app") {
    return [...shared, ...(options.factorio ? [{ protocol: "udp" as const, ports: "34197" }] : [])];
  }
  return [
    ...shared,
    { protocol: "udp", ports: "443" }, // TURN
    { protocol: "tcp", ports: "7881" }, // ICE over TCP fallback
    { protocol: "udp", ports: "7882" }, // all media, single-port mode
    { protocol: "udp", ports: "7885" }, // media for WHIP ingest (OBS)
  ];
};
