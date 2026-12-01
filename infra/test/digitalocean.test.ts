// Lifecycle tests for the custom DigitalOcean resources, run through Alchemy's
// real plan/apply engine against an in-memory API. Nothing is created.
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as DO from "../src/digitalocean/index.ts";
import { tokenFromDoctlConfig } from "../src/digitalocean/Credentials.ts";
import { desiredBody, matches } from "../src/digitalocean/Firewall.ts";
import { keyBody } from "../src/digitalocean/SshKey.ts";
import { makeFakeDigitalOcean } from "./fakeDigitalOcean.ts";

const api = makeFakeDigitalOcean();
const { test } = Test.make({
  providers: DO.providers({ api: api.layer, pollMs: 1, polls: 20, deleteRetryMs: 1, deleteRetries: 20 }),
});

const PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFakeFake me@laptop";

/** The app-server half of the real stack, in miniature. */
const server = (overrides: { size?: string; httpsOnly?: boolean; ip?: string } = {}) =>
  Effect.gen(function* () {
    const key = yield* DO.SshKey("Key", { name: "t-key", publicKey: PUBLIC_KEY });
    const vpc = yield* DO.Vpc("Vpc", { name: "t-vpc", region: "nyc3" });
    const droplet = yield* DO.Droplet("App", {
      name: "t-app",
      region: "nyc3",
      size: overrides.size ?? "s-2vcpu-4gb",
      image: "ubuntu-24-04-x64",
      sshKeyIds: [key.id],
      vpcId: vpc.id,
      ownerTag: "t-stack",
    });
    const firewall = yield* DO.Firewall("Firewall", {
      name: "t-app-fw",
      dropletIds: [droplet.id],
      inbound: overrides.httpsOnly
        ? [{ protocol: "tcp", ports: "443" }]
        : [
            { protocol: "tcp", ports: "80" },
            { protocol: "tcp", ports: "443" },
          ],
    });
    const record = yield* DO.DnsRecord("Dns", {
      domain: "example.com",
      type: "A",
      name: "clips",
      data: overrides.ip ?? droplet.publicIp,
    });
    return { key, vpc, droplet, firewall, record };
  });

const reset = () => {
  for (const map of [api.keys, api.vpcs, api.firewalls, api.droplets, api.records, api.tags]) map.clear();
  api.clearCalls();
};

test.provider("create, no-op redeploy, in-place update, replace, destroy", (stack) =>
  Effect.gen(function* () {
    reset();

    const first = yield* stack.deploy(server());
    expect(api.keys.size).toBe(1);
    expect(api.vpcs.size).toBe(1);
    expect(api.droplets.size).toBe(1);
    const droplet = api.droplets.get(first.droplet.id)!;
    expect(droplet.tags).toEqual(["t-stack"]);
    expect(droplet.vpc_uuid).toBe(first.vpc.id);
    expect(droplet._ssh_keys).toEqual([first.key.id]);
    // The Droplet reported "new" with no addresses at first; the resource waited.
    expect(first.droplet.publicIp).toMatch(/^203\.0\.113\./);
    expect(first.droplet.privateIp).toMatch(/^10\.200\.0\./);
    const firewall = api.firewalls.get(first.firewall.id)!;
    expect(firewall.droplet_ids).toEqual([first.droplet.id]);
    expect(firewall.inbound_rules.map((r: any) => r.ports)).toEqual(["80", "443"]);
    expect([...api.records.values()][0]).toMatchObject({ type: "A", name: "clips", data: first.droplet.publicIp, ttl: 60 });

    // Deploying the same thing again changes nothing.
    api.clearCalls();
    const second = yield* stack.deploy(server());
    expect(api.writes()).toEqual([]);
    expect(second.droplet.id).toBe(first.droplet.id);

    // A firewall rule change is one in-place update.
    api.clearCalls();
    const third = yield* stack.deploy(server({ httpsOnly: true }));
    expect(api.writes()).toEqual([`PUT /v2/firewalls/${first.firewall.id}`]);
    expect(third.firewall.id).toBe(first.firewall.id);
    expect(api.firewalls.get(first.firewall.id)!.inbound_rules.map((r: any) => r.ports)).toEqual(["443"]);

    // A size change replaces the Droplet, and the firewall and DNS record follow it.
    const fourth = yield* stack.deploy(server({ httpsOnly: true, size: "s-4vcpu-8gb" }));
    expect(fourth.droplet.id).not.toBe(first.droplet.id);
    expect([...api.droplets.keys()]).toEqual([fourth.droplet.id]);
    expect(api.firewalls.get(first.firewall.id)!.droplet_ids).toEqual([fourth.droplet.id]);
    expect([...api.records.values()].map((r) => r.data)).toEqual([fourth.droplet.publicIp]);

    // Destroy leaves nothing behind, and waits out the VPC's "has members" refusals.
    yield* stack.destroy();
    expect(api.keys.size + api.vpcs.size + api.firewalls.size + api.droplets.size + api.records.size).toBe(0);
    // Including the tag DigitalOcean made for the Droplet.
    expect([...api.tags]).toEqual([]);
  }),
);

test.provider("an SSH key already in the account is used, never renamed, never deleted", (stack) =>
  Effect.gen(function* () {
    reset();
    api.keys.set(7, { id: 7, fingerprint: "fp:7", public_key: PUBLIC_KEY.replace("me@laptop", "other-comment"), name: "my-laptop" });

    const { key } = yield* stack.deploy(server());
    expect(key.id).toBe(7);
    expect(key.owned).toBe(false);
    expect(api.keys.size).toBe(1);
    expect(api.writes().filter((c) => c.includes("/account/keys"))).toEqual([]);

    yield* stack.destroy();
    expect(api.keys.get(7)).toMatchObject({ name: "my-laptop" });
    expect(api.droplets.size).toBe(0);
  }),
);

test.provider("a Droplet outside the stack with the same name is never matched", (stack) =>
  Effect.gen(function* () {
    reset();
    api.droplets.set(1, { id: 1, name: "t-app", tags: ["someone-else"], vpc_uuid: "other", networks: { v4: [] } });

    const { droplet } = yield* stack.deploy(server());
    expect(droplet.id).not.toBe(1);

    api.tags.add("someone-else");
    yield* stack.destroy();
    expect([...api.tags]).toEqual(["someone-else"]);
    expect([...api.droplets.keys()]).toEqual([1]);
    expect(api.calls.filter((c) => c.endsWith("/droplets/1"))).toEqual([]);
  }),
);

test.provider("a DNS record someone else created is left alone and the deploy fails", (stack) =>
  Effect.gen(function* () {
    reset();
    api.records.set(5, { id: 5, type: "A", name: "clips", data: "198.51.100.1", ttl: 1800, _domain: "example.com" });

    const exit = yield* Effect.exit(stack.deploy(server()));
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("DnsRecordConflict");
    expect(api.records.get(5)).toMatchObject({ data: "198.51.100.1", ttl: 1800 });
    expect(api.records.size).toBe(1);

    yield* stack.destroy();
    expect(api.records.size).toBe(1);
  }),
);

test.provider("an identical DNS record is taken over, then updated in place", (stack) =>
  Effect.gen(function* () {
    reset();
    api.records.set(5, { id: 5, type: "A", name: "clips", data: "192.0.2.9", ttl: 60, _domain: "example.com" });

    const first = yield* stack.deploy(server({ ip: "192.0.2.9" }));
    expect(first.record.id).toBe(5);
    expect(api.writes().filter((c) => c.includes("/records"))).toEqual([]);

    api.clearCalls();
    yield* stack.deploy(server({ ip: "192.0.2.10" }));
    expect(api.writes()).toEqual(["PUT /v2/domains/example.com/records/5"]);
    expect(api.records.get(5)!.data).toBe("192.0.2.10");

    yield* stack.destroy();
    expect(api.records.size).toBe(0);
  }),
);

describe("firewall rule comparison", () => {
  const props = {
    name: "fw",
    dropletIds: [2, 1],
    inbound: [{ protocol: "tcp" as const, ports: "443" }, { protocol: "udp" as const, ports: "7882" }],
  };

  it("defaults to everywhere inbound and allow-all outbound", () => {
    const body = desiredBody(props);
    expect(body.droplet_ids).toEqual([1, 2]);
    expect(body.inbound_rules[0]).toEqual({ protocol: "tcp", ports: "443", sources: { addresses: ["0.0.0.0/0", "::/0"] } });
    expect(body.outbound_rules.map((r) => `${r.protocol}/${r.ports}`)).toEqual(["tcp/0", "udp/0", "icmp/0"]);
  });

  it("matches a live firewall whatever order the API returns things in", () => {
    const body = desiredBody(props);
    const live: any = {
      name: "fw",
      droplet_ids: [2, 1],
      inbound_rules: [...body.inbound_rules].reverse().map((r) => ({ ...r, sources: { addresses: [...r.sources.addresses].reverse() } })),
      outbound_rules: body.outbound_rules,
    };
    expect(matches(live, props)).toBe(true);
    expect(matches({ ...live, droplet_ids: [1] }, props)).toBe(false);
    expect(matches({ ...live, inbound_rules: live.inbound_rules.slice(1) }, props)).toBe(false);
  });
});

describe("small helpers", () => {
  it("reads the token from doctl's config", () => {
    expect(tokenFromDoctlConfig("context: default\naccess-token: dop_v1_abc123\noutput: text\n")).toBe("dop_v1_abc123");
    expect(tokenFromDoctlConfig('access-token: "dop_v1_quoted"\n')).toBe("dop_v1_quoted");
    expect(tokenFromDoctlConfig("access-token: \noutput: text\n")).toBeUndefined();
  });

  it("compares SSH keys without their comment", () => {
    expect(keyBody("ssh-ed25519 AAAA  me@laptop\n")).toBe("ssh-ed25519 AAAA");
    expect(keyBody("ssh-ed25519 AAAA")).toBe(keyBody("ssh-ed25519 AAAA other"));
  });
});
