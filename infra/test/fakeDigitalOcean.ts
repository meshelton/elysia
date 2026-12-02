/**
 * An in-memory DigitalOcean API, served through Effect's HttpClient, so the
 * resources can be exercised without creating anything.
 *
 * It models the behaviour the resources depend on: Droplets that take a few
 * polls to become active, a VPC that cannot be deleted while it has members,
 * and duplicate SSH keys being rejected.
 *
 * MicroVMs behave as the live API did on 2026-12-01: "creating" for a few
 * polls, then "running" with an endpoint; unique names in a region; only the
 * listed size pairs; a delete refused while creating; "terminating" for one
 * read after a delete, then 404; access tokens whose value is shown once.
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
  /** Droplet snapshots, by id. */
  readonly snapshots: Map<number, Json>;
  /** Snapshots made from now on end in "errored". */
  failSnapshots: boolean;
  readonly records: Map<number, Json>;
  readonly microvms: Map<string, Json>;
  /** MicroVM id -> its live access tokens. */
  readonly microvmTokens: Map<string, Json[]>;
  /**
   * The live API answered 405 to every MicroVM update on 2026-12-01, though
   * the update is documented. Set this to answer the same way.
   */
  refuseMicrovmUpdates: boolean;
  /** MicroVMs created from now on end up "failed" instead of "running". */
  failMicrovms: boolean;
  /** Container registries, by name. */
  readonly registries: Map<string, Json>;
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
  const snapshots = new Map<number, Json>();
  /** Action id -> the snapshot it makes and the GETs left before it completes. */
  const actions = new Map<number, { left: number; snapshot: Json; failed: boolean }>();
  const records = new Map<number, Json>();
  const tags = new Set<string>();
  const registries = new Map<string, Json>();
  const microvms = new Map<string, Json>();
  const microvmTokens = new Map<string, Json[]>();
  const flags = { refuseMicrovmUpdates: false, failMicrovms: false, failSnapshots: false };
  /** MicroVM id -> GETs left before it leaves "creating". */
  const microvmPending = new Map<string, number>();
  /** Deleted MicroVM ids that still answer one GET with "terminating". */
  const microvmLeaving = new Map<string, Json>();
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

  const action = (id: number, dropletId: number, status: string): Json => ({
    id,
    status,
    type: "snapshot",
    started_at: "2026-12-01T00:00:00Z",
    completed_at: status === "completed" ? "2026-12-01T00:01:00Z" : null,
    resource_id: dropletId,
    resource_type: "droplet",
    region: { name: "New York 3", slug: "nyc3", features: [], available: true, sizes: [] },
    region_slug: "nyc3",
  });

  const dropletView = (d: Json): Json => {
    const active = (pending.get(d.id) ?? 0) <= 0;
    return {
      ...d,
      // A server whose cloud-init ends in a power-off (an image build) goes "off" once set up.
      status: !active ? "new" : String(d._user_data ?? "").includes("mode: poweroff") ? "off" : "active",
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

    // Droplet actions and snapshots
    if ((m = path.match(/^\/v2\/droplets\/(\d+)\/actions$/)) && method === "POST") {
      const droplet = droplets.get(Number(m[1]));
      if (!droplet) return NOT_FOUND;
      const id = nextId++;
      actions.set(id, {
        left: 2,
        failed: flags.failSnapshots,
        snapshot: { id: String(nextId++), name: body.name, regions: ["nyc3"], created_at: "2026-12-01T00:00:00Z", resource_id: String(droplet.id), resource_type: "droplet", min_disk_size: 80, size_gigabytes: 6.5, tags: [] },
      });
      return { status: 201, body: { action: action(id, droplet.id, "in-progress") } };
    }
    if ((m = path.match(/^\/v2\/droplets\/(\d+)\/actions\/(\d+)$/)) && method === "GET") {
      const pendingAction = actions.get(Number(m[2]));
      if (!pendingAction) return NOT_FOUND;
      pendingAction.left -= 1;
      if (pendingAction.left > 0) return { status: 200, body: { action: action(Number(m[2]), Number(m[1]), "in-progress") } };
      if (pendingAction.failed) return { status: 200, body: { action: action(Number(m[2]), Number(m[1]), "errored") } };
      snapshots.set(Number(pendingAction.snapshot.id), pendingAction.snapshot);
      return { status: 200, body: { action: action(Number(m[2]), Number(m[1]), "completed") } };
    }
    if (path === "/v2/snapshots" && method === "GET") return list("snapshots", snapshots.values());
    if ((m = path.match(/^\/v2\/snapshots\/(\d+)$/))) {
      const snapshot = snapshots.get(Number(m[1]));
      if (!snapshot) return NOT_FOUND;
      if (method === "GET") return { status: 200, body: { snapshot } };
      if (method === "DELETE") return snapshots.delete(Number(m[1])), { status: 204, body: undefined };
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

    // MicroVMs
    const microvmView = (vm: Json): Json => {
      const creating = (microvmPending.get(vm.id) ?? 0) > 0;
      const state = creating ? "creating" : vm._fails ? "failed" : vm._state;
      const { _fails, _state, _environment, ...shown } = vm;
      return {
        ...shown,
        state,
        ...(state === "failed" ? { failure_reason: "image pull failed" } : {}),
        urls: [
          creating || state === "failed"
            ? { id: `url-${vm.id}`, port: vm._port, default: true, status: "PENDING" }
            : { id: `url-${vm.id}`, hostname: `${vm.id}.${vm.region}.microvm.ondigitalocean.com`, port: vm._port, default: true, status: "ACTIVE" },
        ],
      };
    };
    const microvmError = (status: number, code: string, message: string) => ({ status, body: { code, message } });
    if (path === "/v2/microvms" && method === "GET") {
      const tag = query.get("tag_name");
      const region = query.get("region");
      const name = query.get("name")?.toLowerCase();
      const matching = [...microvms.values()].filter(
        (vm) =>
          (!tag || vm.tags.includes(tag)) &&
          (!region || vm.region === region) &&
          (!name || vm.name.toLowerCase().includes(name)),
      );
      return list("microvms", matching.map(microvmView));
    }
    if (path === "/v2/microvms" && method === "POST") {
      const size = body.size ?? {};
      if (![1, 2, 4, 8, 16].includes(size.cpu) || size.memory !== size.cpu * 2048) {
        return microvmError(400, "INVALID_SIZE", "no supported size matches the requested resources");
      }
      if ([...microvms.values()].some((vm) => vm.name === body.name && vm.region === body.region)) {
        return microvmError(409, "ALREADY_EXISTS", "already exists");
      }
      const id = `mvm-${nextId++}`;
      const vm = {
        id,
        name: body.name,
        region: body.region,
        size: { ...size, disk: 50 },
        source: body.source,
        networking: "public",
        auto_pause: { enabled: true, idle_timeout: body.auto_pause?.idle_timeout ?? "5m0s" },
        auto_resume: true,
        ports: [body.http_port ?? 8080],
        tags: body.tags ?? [],
        created_at: "2026-12-01T00:00:00Z",
        _port: body.http_port ?? 8080,
        _state: "running",
        _fails: flags.failMicrovms,
        // Kept for assertions; the real API never returns these.
        _environment: body.environment,
      };
      microvms.set(id, vm);
      microvmTokens.set(id, []);
      microvmPending.set(id, options.pollsUntilActive ?? 2);
      return { status: 201, body: { microvm: microvmView(vm) } };
    }
    if ((m = path.match(/^\/v2\/microvms\/([^/]+)$/))) {
      const id = m[1]!;
      const vm = microvms.get(id);
      if (!vm) {
        const leaving = microvmLeaving.get(id);
        if (leaving && method === "GET") {
          microvmLeaving.delete(id);
          return { status: 200, body: { microvm: { ...microvmView(leaving), state: "terminating" } } };
        }
        // The live API answers 204 to a second delete.
        if (method === "DELETE") return { status: 204, body: undefined };
        return microvmError(404, "NOT_FOUND", "MicroVM not found");
      }
      if (method === "GET") {
        microvmPending.set(id, (microvmPending.get(id) ?? 0) - 1);
        return { status: 200, body: { microvm: microvmView(vm) } };
      }
      if (method === "PATCH") {
        if (flags.refuseMicrovmUpdates) return { status: 405, body: undefined };
        const allowed = ["name", "tags", "auto_pause"];
        if (Object.keys(body).some((key) => !allowed.includes(key))) {
          return microvmError(400, "INVALID_ARGUMENT", "only name, tags and auto_pause can change");
        }
        Object.assign(vm, { name: body.name ?? vm.name, tags: body.tags ?? vm.tags });
        return { status: 200, body: { microvm: microvmView(vm) } };
      }
      if (method === "DELETE") {
        if ((microvmPending.get(id) ?? 0) > 0) {
          return microvmError(400, "FAILED_PRECONDITION", "MicroVM is being created");
        }
        microvms.delete(id);
        microvmTokens.delete(id);
        microvmLeaving.set(id, vm);
        return { status: 204, body: undefined };
      }
    }
    if ((m = path.match(/^\/v2\/microvms\/([^/]+)\/access_tokens$/))) {
      const tokens = microvmTokens.get(m[1]!);
      if (!tokens) return microvmError(404, "NOT_FOUND", "MicroVM not found");
      if (method === "GET") {
        return { status: 200, body: { access_tokens: tokens.map(({ token, ...shown }) => shown) } };
      }
      if (method === "POST") {
        if (tokens.some((t) => t.name === body.name)) return microvmError(409, "ALREADY_EXISTS", "already exists");
        if (tokens.length >= 10) return microvmError(400, "FAILED_PRECONDITION", "too many access tokens");
        const id = `tok-${nextId++}`;
        const token = { id, micro_vm_id: m[1]!, name: body.name, created_at: "2026-12-01T00:00:00Z", token: `doo_v1_${id}` };
        tokens.push(token);
        return { status: 201, body: { access_token: token } };
      }
    }
    if ((m = path.match(/^\/v2\/microvms\/([^/]+)\/access_tokens\/([^/]+)$/)) && method === "DELETE") {
      const tokens = microvmTokens.get(m[1]!);
      const at = tokens?.findIndex((t) => t.id === m![2]) ?? -1;
      if (!tokens || at < 0) return microvmError(404, "NOT_FOUND", "access token not found");
      tokens.splice(at, 1);
      return { status: 204, body: undefined };
    }

    // Container registries
    if (path === "/v2/registries" && method === "POST") {
      if (registries.has(body.name)) {
        return { status: 409, body: { id: "conflict", message: "name already exists" } };
      }
      const registry = {
        name: body.name,
        region: body.region,
        created_at: "2026-12-01T00:00:00Z",
        _tier: body.subscription_tier_slug,
      };
      registries.set(registry.name, registry);
      return { status: 201, body: { registry } };
    }
    if ((m = path.match(/^\/v2\/registries\/([^/]+)$/))) {
      const registry = registries.get(m[1]!);
      if (!registry) return NOT_FOUND;
      if (method === "GET") return { status: 200, body: { registry } };
      if (method === "DELETE") return registries.delete(registry.name), { status: 204, body: undefined };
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
    snapshots,
    get failSnapshots() {
      return flags.failSnapshots;
    },
    set failSnapshots(value: boolean) {
      flags.failSnapshots = value;
    },
    records,
    tags,
    registries,
    microvms,
    microvmTokens,
    get refuseMicrovmUpdates() {
      return flags.refuseMicrovmUpdates;
    },
    set refuseMicrovmUpdates(value: boolean) {
      flags.refuseMicrovmUpdates = value;
    },
    get failMicrovms() {
      return flags.failMicrovms;
    },
    set failMicrovms(value: boolean) {
      flags.failMicrovms = value;
    },
    calls,
    writes: () => calls.filter((c) => !c.startsWith("GET ")),
    clearCalls: () => void (calls.length = 0),
  };
};
