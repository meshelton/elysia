/**
 * Configuration for LiveKit server, Egress, Ingress and the two Caddy
 * containers, as plain functions of a few values.
 *
 * LiveKit reads YAML, and JSON is YAML, so configs are built as objects.
 */

/** Pinned images (checked 2026-11-30). */
export const IMAGES = {
  livekit: "livekit/livekit-server:v1.13.11",
  egress: "livekit/egress:v1.15.0",
  ingress: "livekit/ingress:v1.6.0",
  redis: "redis:8.8.4",
  caddy: "caddy:2.11.9",
} as const;

/** Ports on the media server. Only the ones marked public are in its firewall. */
export const PORTS = {
  /** LiveKit API and WebSocket signalling; Caddy proxies to it. */
  livekit: 7880,
  /** ICE over TCP fallback. Public. */
  rtcTcp: 7881,
  /** All WebRTC media, single-port mode. Public. */
  rtcUdp: 7882,
  /** Embedded TURN over UDP. Public. */
  turnUdp: 443,
  redis: 6379,
  /** Ingress WHIP endpoint; Caddy proxies `/w` to it. */
  whip: 8080,
  /** WebRTC media for WHIP ingest. Public. */
  whipUdp: 7885,
} as const;

/** CPU cores Egress reserves per recorded track. */
export const TRACK_CPU_COST = 0.2;
/** Longest single recording, well above the longest night. */
export const MAX_RECORDING = "8h";

export interface LiveKitKeys {
  apiKey: string;
  apiSecret: string;
}

const LOCAL = "127.0.0.1";

export const livekitConfig = (keys: LiveKitKeys, hostname: string, webhookUrl: string) => ({
  port: PORTS.livekit,
  rtc: {
    tcp_port: PORTS.rtcTcp,
    // One UDP port carries all media, so one firewall rule covers it.
    udp_port: PORTS.rtcUdp,
    // The Droplet's public address is not on an interface the process can see.
    use_external_ip: true,
  },
  redis: { address: `${LOCAL}:${PORTS.redis}` },
  keys: { [keys.apiKey]: keys.apiSecret },
  turn: { enabled: true, domain: hostname, udp_port: PORTS.turnUdp },
  ingress: { whip_base_url: `https://${hostname}/w` },
  // Room, track and egress events go to the API, signed with the API key.
  webhook: { api_key: keys.apiKey, urls: [webhookUrl] },
});

const serviceBase = (keys: LiveKitKeys) => ({
  api_key: keys.apiKey,
  api_secret: keys.apiSecret,
  ws_url: `ws://${LOCAL}:${PORTS.livekit}`,
  redis: { address: `${LOCAL}:${PORTS.redis}` },
});

export const egressConfig = (keys: LiveKitKeys) => ({
  ...serviceBase(keys),
  // The server is reached on localhost without TLS; Caddy terminates TLS for everyone else.
  insecure: true,
  // Egress admits a request only if it has this many CPU cores free, and the
  // default for a track is a whole core. Measured, a track egress averages
  // 0.02-0.08 of a core and peaks at 0.2. At the default, a room where nine
  // tracks start together had three of them wait 16 seconds to be recorded.
  cpu_cost: { track_cpu_cost: TRACK_CPU_COST },
  // One file per track for the whole night, however long it runs.
  session_limits: { file_output_max_duration: MAX_RECORDING },
});

export const ingressConfig = (keys: LiveKitKeys) => ({
  ...serviceBase(keys),
  whip_port: PORTS.whip,
  rtc_config: { udp_port: PORTS.whipUdp, use_external_ip: true },
  // CPU cores reserved per session, at Ingress's recommended values. WHIP
  // with transcoding bypassed (the OBS path) is the cheap one.
  cpu_cost: {
    rtmp_cpu_cost: 2,
    whip_cpu_cost: 2,
    whip_bypass_transcoding_cpu_cost: 0.1,
    url_cpu_cost: 2,
  },
});

/** Caddy on the media server: signalling to LiveKit, WHIP ingest to Ingress. */
export const mediaCaddyfile = (hostname: string): string =>
  [
    // HTTP/1 and HTTP/2 only: HTTP/3 would take 443/UDP, which is LiveKit's TURN port.
    `{`,
    `\tservers {`,
    `\t\tprotocols h1 h2`,
    `\t}`,
    `}`,
    `${hostname} {`,
    `\thandle /w* {`,
    `\t\treverse_proxy ${LOCAL}:${PORTS.whip}`,
    `\t}`,
    `\thandle {`,
    `\t\treverse_proxy ${LOCAL}:${PORTS.livekit}`,
    `\t}`,
    `}`,
    ``,
  ].join("\n");

/**
 * Caddy on the app server: `/api` goes to the API server, everything else is
 * the site's static files. A path that is not a file is a page inside the
 * app (e.g. `/sessions/<id>`), so it gets `index.html` and the app's own
 * router takes over.
 */
export const appCaddyfile = (hostname: string, upstream: string, relay?: string): string =>
  [
    `${hostname} {`,
    `\thandle /api/* {`,
    `\t\treverse_proxy ${upstream}`,
    `\t}`,
    // The relay's signalling socket, WHIP and the API's signed commands (D49).
    ...(relay ? [`\thandle /v1/* {`, `\t\treverse_proxy ${relay}`, `\t}`] : []),
    `\thandle {`,
    `\t\troot * /srv`,
    `\t\ttry_files {path} /index.html`,
    `\t\tfile_server`,
    `\t}`,
    `}`,
    ``,
  ].join("\n");

/** Write the Caddyfile from the environment, then run Caddy. Avoids a host file mount. */
export const CADDY_COMMAND = [
  "sh",
  "-c",
  'printf "%s" "$CADDYFILE" > /etc/caddy/Caddyfile && exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile',
];
