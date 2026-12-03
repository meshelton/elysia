// The stack's pure pieces: firewall rules, LiveKit and Caddy configuration,
// first-boot setup, and the known_hosts and node-label helpers.
import { describe, expect, it } from "vitest";
import { cloudInit } from "../src/cloudInit.ts";
import { inboundRules } from "../src/firewallRules.ts";
import { keyLines, withoutHost } from "../src/host/HostReady.ts";
import { constraintsFor, labelArgs } from "../src/host/NodeLabels.ts";
import {
  appCaddyfile,
  egressConfig,
  ingressConfig,
  livekitConfig,
  mediaCaddyfile,
} from "../src/media/config.ts";

const options = { vpcRange: "10.108.16.0/20", sshFrom: ["0.0.0.0/0", "::/0"] };
/** Publicly reachable ports, as "proto/port". Rules limited to the VPC are left out. */
const publicPorts = (role: "app" | "media", extra: { factorio?: boolean } = {}) =>
  inboundRules(role, { ...options, ...extra })
    .filter((r) => !r.addresses?.includes(options.vpcRange))
    .map((r) => `${r.protocol}/${r.ports}`)
    .sort();

describe("firewall rules (DESIGN.md, Firewall and ports)", () => {
  it("app server: 80 and 443 TCP, plus SSH for deploys", () => {
    expect(publicPorts("app")).toEqual(["tcp/22", "tcp/443", "tcp/80"]);
  });

  it("app server: 34197/UDP only when the Factorio module is on", () => {
    expect(publicPorts("app", { factorio: true })).toContain("udp/34197");
    expect(publicPorts("media", { factorio: true })).not.toContain("udp/34197");
  });

  it("media server: signalling, TURN, ICE over TCP, single media port, WHIP media", () => {
    expect(publicPorts("media")).toEqual(
      ["tcp/22", "tcp/443", "tcp/7881", "tcp/80", "udp/443", "udp/7882", "udp/7885"].sort(),
    );
  });

  it("Postgres, Redis, the registry and swarm ports are never public", () => {
    for (const role of ["app", "media"] as const) {
      const ports = publicPorts(role, { factorio: true });
      for (const closed of ["5432", "6379", "5000", "2377", "7946", "4789", "7880", "all"]) {
        expect(ports.some((p) => p.endsWith(`/${closed}`)), `${role} ${closed}`).toBe(false);
      }
    }
  });

  it("everything inside the VPC is allowed, and nothing wider than the VPC", () => {
    const internal = inboundRules("media", options).filter((r) => r.ports === "all");
    expect(internal.map((r) => r.protocol).sort()).toEqual(["tcp", "udp"]);
    expect(internal.every((r) => JSON.stringify(r.addresses) === JSON.stringify([options.vpcRange]))).toBe(true);
  });

  it("the relay's one media port is open on the app server only when the relay runs there", () => {
    const relay = inboundRules("app", { ...options, relay: true }).filter((r) => r.ports === "44444");
    expect(relay.map((r) => r.protocol).sort()).toEqual(["tcp", "udp"]);
    expect(inboundRules("app", options).some((r) => r.ports === "44444")).toBe(false);
  });

  it("SSH can be limited to one address", () => {
    const rules = inboundRules("app", { ...options, sshFrom: ["203.0.113.7/32"] });
    expect(rules.find((r) => r.ports === "22")?.addresses).toEqual(["203.0.113.7/32"]);
  });
});

describe("LiveKit configuration", () => {
  const keys = { apiKey: "APIabc", apiSecret: "s3cret" };

  it("runs in single-UDP-port mode on 7882 with TCP fallback on 7881", () => {
    const config = livekitConfig(keys, "live.example.com", "https://clips.example.com/webhooks/livekit");
    expect(config.rtc).toEqual({ tcp_port: 7881, udp_port: 7882, use_external_ip: true });
    expect("port_range_start" in config.rtc).toBe(false);
    expect(config.keys).toEqual({ APIabc: "s3cret" });
    expect(config.turn).toEqual({ enabled: true, domain: "live.example.com", udp_port: 443 });
    expect(config.ingress.whip_base_url).toBe("https://live.example.com/w");
    expect(config.webhook).toEqual({ api_key: "APIabc", urls: ["https://clips.example.com/webhooks/livekit"] });
  });

  it("points Egress and Ingress at the same server and Redis", () => {
    const server = livekitConfig(keys, "live.example.com", "https://clips.example.com/webhooks/livekit");
    for (const config of [egressConfig(keys), ingressConfig(keys)]) {
      expect(config.ws_url).toBe("ws://127.0.0.1:7880");
      expect(config.redis).toEqual(server.redis);
      expect(config.api_key).toBe("APIabc");
    }
    expect(ingressConfig(keys).rtc_config.udp_port).toBe(7885);
  });

  it("lets a 4-core server start a whole room's tracks at once, and record all night", () => {
    const egress = egressConfig(keys);
    // Five people with camera and mic, two game feeds with audio, and headroom.
    expect(Math.floor(4 / egress.cpu_cost.track_cpu_cost)).toBeGreaterThanOrEqual(16);
    expect(egress.session_limits.file_output_max_duration).toBe("8h");
  });
});

describe("Caddy configuration", () => {
  it("media: WHIP to Ingress, everything else to LiveKit, and no HTTP/3", () => {
    const file = mediaCaddyfile("live.example.com");
    expect(file).toContain("live.example.com {");
    expect(file).toMatch(/handle \/w\* \{\s+reverse_proxy 127\.0\.0\.1:8080/);
    expect(file).toMatch(/handle \{\s+reverse_proxy 127\.0\.0\.1:7880/);
    // HTTP/3 would bind 443/UDP, which belongs to LiveKit's TURN server.
    expect(file).toContain("protocols h1 h2");
  });

  it("app: /api to the API server, everything else the site, with pages falling back to index.html", () => {
    const file = appCaddyfile("clips.example.com", "api:3000");
    expect(file).toContain("clips.example.com {");
    expect(file).toMatch(/handle \/api\/\* \{\s+reverse_proxy api:3000/);
    expect(file).toMatch(/handle \{\s+root \* \/srv\s+try_files \{path\} \/index\.html\s+file_server/);
    expect(file).not.toContain("/v1/");
  });

  it("app with the relay: /v1 to the relay, before the site", () => {
    const file = appCaddyfile("clips.example.com", "api:3000", "10.0.0.2:8787");
    expect(file).toMatch(/handle \/v1\/\* \{\s+reverse_proxy 10\.0\.0\.2:8787/);
    expect(file.indexOf("/v1/")).toBeLessThan(file.indexOf("root * /srv"));
  });
});

describe("first-boot setup", () => {
  it("installs Docker and widens sshd's connection limits on both servers", () => {
    for (const role of ["app", "media"] as const) {
      const text = cloudInit(role);
      expect(text.startsWith("#cloud-config\n")).toBe(true);
      expect(text).toContain("get.docker.com");
      expect(text).toContain("MaxStartups 100:30:200");
      expect(text).toContain("PasswordAuthentication no");
    }
  });

  it("raises UDP buffers only on the media server", () => {
    expect(cloudInit("media")).toContain("net.core.rmem_max");
    expect(cloudInit("app")).not.toContain("net.core.rmem_max");
  });
});

describe("known_hosts editing", () => {
  const file = [
    "github.com ssh-ed25519 AAAAgithub",
    "# 203.0.113.5:22 SSH-2.0-OpenSSH_9.6",
    "203.0.113.5 ssh-ed25519 AAAAold",
    "203.0.113.50 ssh-ed25519 AAAAother",
    "host.example.com,203.0.113.5 ssh-rsa AAAAshared",
    "|1|hashed|entry ssh-ed25519 AAAAhashed",
    "",
  ].join("\n");

  it("removes only the entries and keyscan comments for that host", () => {
    expect(withoutHost(file, "203.0.113.5").split("\n")).toEqual([
      "github.com ssh-ed25519 AAAAgithub",
      "203.0.113.50 ssh-ed25519 AAAAother",
      "|1|hashed|entry ssh-ed25519 AAAAhashed",
      "",
    ]);
  });

  it("leaves the file byte-for-byte alone when the host is not in it", () => {
    expect(withoutHost(file, "198.51.100.1")).toBe(file);
  });

  it("keeps keyscan's key lines and drops its comments", () => {
    expect(keyLines("# 203.0.113.5:22 SSH-2.0-OpenSSH_9.6\n203.0.113.5 ssh-ed25519 AAAAnew\n")).toBe(
      "203.0.113.5 ssh-ed25519 AAAAnew",
    );
  });
});

describe("swarm node labels", () => {
  it("turns labels into update arguments and matching constraints", () => {
    expect(labelArgs({ role: "media" })).toBe("--label-add role=media");
    expect(constraintsFor({ role: "media" })).toEqual(["node.labels.role==media"]);
  });

  it("rejects anything that could break out of the shell command", () => {
    expect(() => labelArgs({ role: "media; rm -rf /" })).toThrow();
    expect(() => labelArgs({ "a b": "x" })).toThrow();
  });
});
