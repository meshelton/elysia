/**
 * An in-memory DigitalOcean API, served through Effect's HttpClient, so the
 * resources can be exercised without creating anything.
 *
 * It models the behaviour the resources depend on: Droplets that take a few
 * polls to become active, a VPC that cannot be deleted while it has members,
 * and duplicate SSH keys being rejected.
 */
import * as DigitalOcean from "@distilled.cloud/digitalocean";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

type Json = Record<string, any>;

export interface FakeDigitalOcean {
  readonly layer: Layer.Layer<DigitalOcean.Credentials | HttpClient.HttpClient>;
  readonly keys: Map<number, Json>;
  readonly vpcs: Map<string, Json>;
  readonly firewalls: Map<string, Json>;
  readonly droplets: Map<number, Json>;
  readonly records: Map<number, Json>;
  /** Tags, which the real API creates when a Droplet is created with one. */
  readonly tags: Set<string>;
  /** Every request so far, as "METHOD /path". */
  readonly calls: string[];
  /** Requests that change something (everything but GET). */
  writes(): string[];
  clearCalls(): void;
}

const NOT_FOUND = { status: 404, body: { id: "not_found", message: "The resource you requested could not be found." } };

export const makeFakeDigitalOcean = (options: { pollsUntilActive?: number } = {}): FakeDigitalOcean => {
  const keys = new Map<number, Json>();
  const vpcs = new Map<string, Json>();
  const firewalls = new Map<string, Json>();
  const droplets = new Map<number, Json>();
  const records = new Map<number, Json>();
  const tags = new Set<string>();
  const calls: string[] = [];
  /** Droplet id -> GETs left before it reports "active". */
  const pending = new Map<number, number>();
  /** VPC id -> delete attempts still refused after its last Droplet went away. */
  const lingering = new Map<string, number>();
  let nextId = 1000;
  let nextIp = 10;

  const list = (name: string, values: Iterable<Json>) => {
    const items = [...values];
    return { status: 200, body: { [name]: items, links: {}, meta: { total: items.length } } };
  };

  const dropletView = (d: Json): Json => {
    const active = (pending.get(d.id) ?? 0) <= 0;
    return {
      ...d,
      status: active ? "active" : "new",
      networks: active ? d.networks : { v4: [], v6: [] },
    };
  };

  const route = (method: string, path: string, query: URLSearchParams, body: Json) => {
    let m: RegExpMatchArray | null;

    // SSH keys
    if (path === "/v2/account/keys" && method === "GET") return list("ssh_keys", keys.values());
    if (path === "/v2/account/keys" && method === "POST") {
      if ([...keys.values()].some((k) => k.public_key === body.public_key)) {
        return { status: 422, body: { id: "unprocessable_entity", message: "SSH Key is already in use on your account" } };
      }
      const key = { id: nextId++, fingerprint: `fp:${nextId}`, public_key: body.public_key, name: body.name };
      keys.set(key.id, key);
      return { status: 201, body: { ssh_key: key } };
    }
    if ((m = path.match(/^\/v2\/account\/keys\/(\d+)$/))) {
      const key = keys.get(Number(m[1]));
      if (!key) return NOT_FOUND;
      if (method === "GET") return { status: 200, body: { ssh_key: key } };
      if (method === "PUT") return { status: 200, body: { ssh_key: Object.assign(key, { name: body.name }) } };
      if (method === "DELETE") return keys.delete(key.id), { status: 204, body: undefined };
    }

    // VPCs
    if (path === "/v2/vpcs" && method === "GET") return list("vpcs", vpcs.values());
    if (path === "/v2/vpcs" && method === "POST") {
      const id = `vpc-${nextId++}`;
      const vpc = {
        id,
        urn: `do:vpc:${id}`,
        name: body.name,
        description: body.description ?? "",
        region: body.region,
        ip_range: body.ip_range ?? "10.200.0.0/20",
        default: false,
        created_at: "2026-11-30T00:00:00Z",
      };
      vpcs.set(id, vpc);
      return { status: 201, body: { vpc } };
    }
    if ((m = path.match(/^\/v2\/vpcs\/([^/]+)$/))) {
      const vpc = vpcs.get(m[1]!);
      if (!vpc) return NOT_FOUND;
      if (method === "GET") return { status: 200, body: { vpc } };
      if (method === "PUT" || method === "PATCH") {
        Object.assign(vpc, { name: body.name ?? vpc.name, description: body.description ?? vpc.description });
        return { status: 200, body: { vpc } };
      }
      if (method === "DELETE") {
        const members = [...droplets.values()].some((d) => d.vpc_uuid === vpc.id);
        const waits = lingering.get(vpc.id) ?? 0;
        if (members || waits > 0) {
          lingering.set(vpc.id, Math.max(0, waits - 1));
          return { status: 403, body: { id: "forbidden", message: "Can not delete VPC with members" } };
        }
        vpcs.delete(vpc.id);
        return { status: 204, body: undefined };
      }
    }

    // Firewalls
    if (path === "/v2/firewalls" && method === "GET") return list("firewalls", firewalls.values());
    if (path === "/v2/firewalls" && method === "POST") {
      const firewall = { id: `fw-${nextId++}`, status: "succeeded", created_at: "2026-11-30T00:00:00Z", pending_changes: [], tags: [], ...body };
      firewalls.set(firewall.id, firewall);
      return { status: 202, body: { firewall } };
    }
    if ((m = path.match(/^\/v2\/firewalls\/([^/]+)$/))) {
      const firewall = firewalls.get(m[1]!);
      if (!firewall) return NOT_FOUND;
      if (method === "GET") return { status: 200, body: { firewall } };
      if (method === "PUT") return { status: 200, body: { firewall: Object.assign(firewall, body) } };
      if (method === "DELETE") return firewalls.delete(firewall.id), { status: 204, body: undefined };
    }

    // Droplets
    if (path === "/v2/droplets" && method === "GET") {
      const tag = query.get("tag_name");
      const matching = [...droplets.values()].filter((d) => !tag || d.tags.includes(tag));
      return list("droplets", matching.map(dropletView));
    }
    if (path === "/v2/droplets" && method === "POST") {
      const id = nextId++;
      const ip = nextIp++;
      const droplet = {
        id,
        name: body.name,
        memory: 4096,
        vcpus: 2,
        disk: 80,
        locked: false,
        created_at: "2026-11-30T00:00:00Z",
        features: ["monitoring", "droplet_agent", "private_networking"],
        backup_ids: [],
        next_backup_window: null,
        snapshot_ids: [],
        image: { id: 1, name: "24.04 (LTS) x64", distribution: "Ubuntu", slug: body.image, public: true, regions: ["nyc3"], created_at: "2026-01-01T00:00:00Z", type: "base", min_disk_size: 7, size_gigabytes: 0.4, description: "Ubuntu", tags: [], status: "available" },
        volume_ids: [],
        size: { slug: body.size, memory: 4096, vcpus: 2, disk: 80, transfer: 4, price_monthly: 24, price_hourly: 0.0357, regions: ["nyc3"], available: true, description: "Basic" },
        size_slug: body.size,
        networks: {
          v4: [
            { ip_address: `10.200.0.${ip}`, netmask: "255.255.240.0", gateway: "10.200.0.1", type: "private" },
            { ip_address: `203.0.113.${ip}`, netmask: "255.255.255.0", gateway: "203.0.113.1", type: "public" },
          ],
          v6: [],
        },
        region: { name: "New York 3", slug: body.region, features: ["metadata"], available: true, sizes: [body.size] },
        tags: body.tags ?? [],
        vpc_uuid: body.vpc_uuid,
        // Kept for assertions; the real API does not echo these.
        _ssh_keys: body.ssh_keys,
        _user_data: body.user_data,
      };
      droplets.set(id, droplet);
      for (const tag of droplet.tags) tags.add(tag);
      pending.set(id, options.pollsUntilActive ?? 2);
      return { status: 202, body: { droplet: dropletView(droplet), links: {} } };
    }
    if ((m = path.match(/^\/v2\/droplets\/(\d+)$/))) {
      const droplet = droplets.get(Number(m[1]));
      if (!droplet) return NOT_FOUND;
      if (method === "GET") {
        pending.set(droplet.id, (pending.get(droplet.id) ?? 0) - 1);
        return { status: 200, body: { droplet: dropletView(droplet) } };
      }
      if (method === "DELETE") {
        droplets.delete(droplet.id);
        if (droplet.vpc_uuid) lingering.set(droplet.vpc_uuid, 2);
        return { status: 204, body: undefined };
      }
    }

    // Tags
    if ((m = path.match(/^\/v2\/tags\/([^/]+)$/)) && method === "DELETE") {
      return tags.delete(m[1]!) ? { status: 204, body: undefined } : NOT_FOUND;
    }

    // DNS records
    if ((m = path.match(/^\/v2\/domains\/([^/]+)\/records$/))) {
      const domain = m[1]!;
      if (method === "GET") {
        const name = query.get("name");
        const type = query.get("type");
        const matching = [...records.values()].filter(
          (r) => r._domain === domain && (!name || `${r.name}.${domain}` === name) && (!type || r.type === type),
        );
        return list("domain_records", matching);
      }
      if (method === "POST") {
        const record = { id: nextId++, type: body.type, name: body.name, data: body.data, ttl: body.ttl ?? 1800, priority: null, port: null, weight: null, flags: null, tag: null, _domain: domain };
        records.set(record.id, record);
        return { status: 201, body: { domain_record: record } };
      }
    }
    if ((m = path.match(/^\/v2\/domains\/([^/]+)\/records\/(\d+)$/))) {
      const record = records.get(Number(m[2]));
      if (!record || record._domain !== m[1]) return NOT_FOUND;
      if (method === "GET") return { status: 200, body: { domain_record: record } };
      if (method === "PUT" || method === "PATCH") {
        Object.assign(record, { data: body.data ?? record.data, ttl: body.ttl ?? record.ttl });
        return { status: 200, body: { domain_record: record } };
      }
      if (method === "DELETE") return records.delete(record.id), { status: 204, body: undefined };
    }

    return { status: 501, body: { id: "not_implemented", message: `fake API has no ${method} ${path}` } };
  };

  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const raw = request.body as { _tag: string; body?: Uint8Array };
      const text = raw._tag === "Uint8Array" && raw.body ? new TextDecoder().decode(raw.body) : "";
      calls.push(`${request.method} ${url.pathname}`);
      const result = route(request.method, url.pathname, url.searchParams, text ? JSON.parse(text) : {});
      return HttpClientResponse.fromWeb(
        request,
        new Response(result.body === undefined ? null : JSON.stringify(result.body), {
          status: result.status,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );

  return {
    layer: Layer.mergeAll(
      Layer.succeed(HttpClient.HttpClient, client),
      DigitalOcean.fromApiKey({ apiKey: Redacted.make("fake-token"), apiBaseUrl: "https://fake.invalid" }),
    ),
    keys,
    vpcs,
    firewalls,
    droplets,
    records,
    tags,
    calls,
    writes: () => calls.filter((c) => !c.startsWith("GET ")),
    clearCalls: () => void (calls.length = 0),
  };
};
