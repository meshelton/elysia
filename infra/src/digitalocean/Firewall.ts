import * as DigitalOcean from "@distilled.cloud/digitalocean";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { ignoreMissing, orUndefinedIfMissing } from "./common.ts";
import type { Providers } from "./Providers.ts";

export interface FirewallRule {
  protocol: "tcp" | "udp" | "icmp";
  /** A port ("443"), a range ("8000-9000") or "all". Ignored for icmp. */
  ports?: string;
  /** CIDR blocks. Defaults to everywhere (IPv4 and IPv6). */
  addresses?: string[];
}

export interface FirewallProps {
  /** Unique within the stack; the stack finds its firewall again by this name. */
  name: string;
  /** Droplets the firewall protects. Everything not listed in `inbound` is dropped. */
  dropletIds: number[];
  inbound: FirewallRule[];
  /** Defaults to allowing all outbound traffic. */
  outbound?: FirewallRule[];
}

export interface FirewallAttributes {
  id: string;
  name: string;
}

export type Firewall = Resource<"DigitalOcean.Firewall", FirewallProps, FirewallAttributes, never, Providers>;
export const Firewall = Resource<Firewall>("DigitalOcean.Firewall");

const EVERYWHERE = ["0.0.0.0/0", "::/0"];

export const ALLOW_ALL_OUTBOUND: FirewallRule[] = [
  { protocol: "tcp", ports: "all" },
  { protocol: "udp", ports: "all" },
  { protocol: "icmp" },
];

interface WireRule {
  protocol: string;
  ports: string;
  addresses: string[];
}

/** One comparable form for desired rules and rules read back from the API. */
const normalize = (rule: { protocol: string; ports?: string; addresses?: readonly string[] }): WireRule => ({
  protocol: rule.protocol,
  // The API reports "all" as "0" and a single-port range as the port itself.
  ports: rule.protocol === "icmp" || !rule.ports || rule.ports === "all" ? "0" : rule.ports,
  addresses: [...(rule.addresses?.length ? rule.addresses : EVERYWHERE)].sort(),
});

const key = (rules: WireRule[]): string =>
  JSON.stringify([...rules].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));

/** What the firewall should be, as the API's request body. */
export const desiredBody = (props: FirewallProps) => {
  const inbound = props.inbound.map(normalize);
  const outbound = (props.outbound ?? ALLOW_ALL_OUTBOUND).map(normalize);
  return {
    name: props.name,
    droplet_ids: [...props.dropletIds].sort((a, b) => a - b),
    inbound_rules: inbound.map((r) => ({
      protocol: r.protocol,
      ports: r.ports,
      sources: { addresses: r.addresses },
    })),
    outbound_rules: outbound.map((r) => ({
      protocol: r.protocol,
      ports: r.ports,
      destinations: { addresses: r.addresses },
    })),
  };
};

/** True when the live firewall already matches the desired one. */
export const matches = (live: DigitalOcean.Firewall, props: FirewallProps): boolean => {
  const want = desiredBody(props);
  const liveIn = (live.inbound_rules ?? []).map((r) =>
    normalize({ protocol: r.protocol, ports: r.ports, addresses: r.sources.addresses ?? [] }),
  );
  const liveOut = (live.outbound_rules ?? []).map((r) =>
    normalize({ protocol: r.protocol, ports: r.ports, addresses: r.destinations.addresses ?? [] }),
  );
  return (
    live.name === want.name &&
    JSON.stringify([...(live.droplet_ids ?? [])].sort((a, b) => a - b)) ===
      JSON.stringify(want.droplet_ids) &&
    key(liveIn) === key(props.inbound.map(normalize)) &&
    key(liveOut) === key((props.outbound ?? ALLOW_ALL_OUTBOUND).map(normalize))
  );
};

export const FirewallProvider = () =>
  Provider.succeed(
    Firewall,
    Firewall.Provider.of({
      stables: ["id"],
      list: () => Effect.succeed([]),
      reconcile: Effect.fn(function* ({ news, output }) {
        let firewall = output
          ? (yield* orUndefinedIfMissing(DigitalOcean.getFirewall({ firewall_id: output.id })))
              ?.firewall
          : undefined;
        if (!firewall) {
          const all = yield* DigitalOcean.listFirewalls({ per_page: 200 });
          firewall = all.firewalls.find((f) => f.name === news.name);
        }
        if (!firewall) {
          firewall = (yield* DigitalOcean.createFirewall(desiredBody(news))).firewall;
        } else if (!matches(firewall, news)) {
          firewall = (yield* DigitalOcean.updateFirewall({
            firewall_id: firewall.id,
            ...desiredBody(news),
          })).firewall;
        }
        return { id: firewall.id, name: firewall.name };
      }),
      delete: Effect.fn(function* ({ output }) {
        yield* ignoreMissing(DigitalOcean.deleteFirewall({ firewall_id: output.id }));
      }),
    }),
  );
