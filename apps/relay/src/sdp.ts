// WHIP speaks SDP; mediasoup does not. These plain functions turn a publisher's
// SDP offer into what mediasoup needs (DTLS parameters and one set of RTP
// parameters per track) and build the SDP answer from a mediasoup transport.
//
// Deliberately narrow: one Opus track and one H.264 track per offer, no
// simulcast, which is what OBS and ffmpeg send. Browsers use mediasoup-client
// and never come through here.

export type OfferCodec = {
  payloadType: number;
  name: string; // lower case, e.g. "h264", "opus", "rtx"
  clockRate: number;
  channels?: number;
  parameters: Record<string, string>;
  feedback: string[]; // e.g. "nack", "nack pli", "transport-cc"
};

export type OfferMedia = {
  kind: string; // "audio", "video", or something we reject
  mid: string;
  codecs: OfferCodec[];
  extensions: { id: number; uri: string }[];
  ssrcs: number[];
  /** Pairs from `a=ssrc-group:FID media rtx`. */
  rtxPairs: { media: number; rtx: number }[];
  cname?: string;
};

export type Offer = {
  iceUfrag: string;
  icePwd: string;
  fingerprint: { algorithm: string; value: string };
  /** The publisher's `a=setup`: "actpass" (OBS, browsers) or "passive" (ffmpeg, which insists on being the DTLS server). */
  setup: string;
  media: OfferMedia[];
};

/**
 * Which DTLS role the publisher plays, and so what our answer's `a=setup` says.
 * We prefer to be the server; a publisher that offers only `passive` gets a client.
 */
export const dtlsRoles = (offerSetup: string): { publisher: "client" | "server"; answerSetup: "passive" | "active" } =>
  offerSetup === "passive" ? { publisher: "server", answerSetup: "active" } : { publisher: "client", answerSetup: "passive" };

/** Parses the parts of an SDP offer that the relay uses. Throws on an offer it cannot use. */
export const parseOffer = (sdp: string): Offer => {
  const lines = sdp.split(/\r?\n/).filter((l) => l.length > 0);
  const media: OfferMedia[] = [];
  // Attributes before the first m= line apply to every media section.
  const session: string[] = [];
  const sections: string[][] = [];
  for (const line of lines) {
    if (line.startsWith("m=")) sections.push([line]);
    else if (sections.length === 0) session.push(line);
    else sections[sections.length - 1]!.push(line);
  }
  const attribute = (from: string[], name: string): string | undefined =>
    from.find((l) => l.startsWith(`a=${name}:`))?.slice(name.length + 3);

  for (const section of sections) {
    const [kind = "", , , ...payloads] = section[0]!.slice(2).split(" ");
    const codecs = new Map<number, OfferCodec>();
    for (const pt of payloads) {
      const n = Number(pt);
      if (Number.isInteger(n)) codecs.set(n, { payloadType: n, name: "", clockRate: 0, parameters: {}, feedback: [] });
    }
    const item: OfferMedia = { kind, mid: attribute(section, "mid") ?? String(media.length), codecs: [], extensions: [], ssrcs: [], rtxPairs: [] };
    for (const line of section) {
      let m: RegExpMatchArray | null;
      if ((m = line.match(/^a=rtpmap:(\d+) ([^/]+)\/(\d+)(?:\/(\d+))?/))) {
        const codec = codecs.get(Number(m[1]));
        if (codec) {
          codec.name = m[2]!.toLowerCase();
          codec.clockRate = Number(m[3]);
          if (m[4]) codec.channels = Number(m[4]);
        }
      } else if ((m = line.match(/^a=fmtp:(\d+) (.*)$/))) {
        const codec = codecs.get(Number(m[1]));
        for (const pair of m[2]!.split(";")) {
          const [key, value = ""] = pair.trim().split("=");
          if (codec && key) codec.parameters[key.toLowerCase()] = value;
        }
      } else if ((m = line.match(/^a=rtcp-fb:(\d+) (.*)$/))) {
        codecs.get(Number(m[1]))?.feedback.push(m[2]!.trim());
      } else if ((m = line.match(/^a=extmap:(\d+)(?:\/\w+)? (\S+)/))) {
        item.extensions.push({ id: Number(m[1]), uri: m[2]! });
      } else if ((m = line.match(/^a=ssrc:(\d+) cname:(.*)$/))) {
        item.cname = m[2];
        if (!item.ssrcs.includes(Number(m[1]))) item.ssrcs.push(Number(m[1]));
      } else if ((m = line.match(/^a=ssrc:(\d+)/))) {
        if (!item.ssrcs.includes(Number(m[1]))) item.ssrcs.push(Number(m[1]));
      } else if ((m = line.match(/^a=ssrc-group:FID (\d+) (\d+)/))) {
        item.rtxPairs.push({ media: Number(m[1]), rtx: Number(m[2]) });
      }
    }
    item.codecs = [...codecs.values()].filter((c) => c.name !== "");
    media.push(item);
  }

  const first = sections[0] ?? [];
  const iceUfrag = attribute(session, "ice-ufrag") ?? attribute(first, "ice-ufrag");
  const icePwd = attribute(session, "ice-pwd") ?? attribute(first, "ice-pwd");
  const fingerprint = attribute(session, "fingerprint") ?? attribute(first, "fingerprint");
  if (!iceUfrag || !icePwd || !fingerprint) throw new Error("offer lacks ICE credentials or a DTLS fingerprint");
  const [algorithm = "", value = ""] = fingerprint.split(" ");
  const setup = attribute(session, "setup") ?? attribute(first, "setup") ?? "actpass";
  return { iceUfrag, icePwd, fingerprint: { algorithm: algorithm.toLowerCase(), value: value.toUpperCase() }, setup, media };
};

/** What the relay accepts from one media section: the codec, and RTX if offered for it. */
export type Accepted = {
  kind: "audio" | "video";
  mid: string;
  codec: OfferCodec;
  rtx?: OfferCodec;
  extensions: { id: number; uri: string }[];
  ssrc?: number;
  rtxSsrc?: number;
  cname?: string;
};

/** Header extensions mediasoup understands on a producer, per kind. */
const KNOWN_EXTENSIONS: Record<"audio" | "video", string[]> = {
  audio: [
    "urn:ietf:params:rtp-hdrext:sdes:mid",
    "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
    "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01",
    "urn:ietf:params:rtp-hdrext:ssrc-audio-level",
    "http://www.webrtc.org/experiments/rtp-hdrext/abs-capture-time",
  ],
  video: [
    "urn:ietf:params:rtp-hdrext:sdes:mid",
    "urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id",
    "urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id",
    "http://www.webrtc.org/experiments/rtp-hdrext/abs-send-time",
    "http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01",
    "urn:3gpp:video-orientation",
    "http://www.webrtc.org/experiments/rtp-hdrext/abs-capture-time",
  ],
};

const KNOWN_FEEDBACK = ["nack", "nack pli", "ccm fir", "transport-cc", "goog-remb"];

/**
 * Picks Opus for an audio section and H.264 (packetization-mode 1) for a video
 * section. Returns undefined for a section the relay does not take.
 */
export const accept = (media: OfferMedia): Accepted | undefined => {
  if (media.kind !== "audio" && media.kind !== "video") return undefined;
  const codec =
    media.kind === "audio"
      ? media.codecs.find((c) => c.name === "opus")
      : media.codecs.find((c) => c.name === "h264" && (c.parameters["packetization-mode"] ?? "0") === "1");
  if (!codec) return undefined;
  const rtx = media.codecs.find((c) => c.name === "rtx" && c.parameters["apt"] === String(codec.payloadType));
  const pair = media.rtxPairs.find((p) => media.ssrcs.includes(p.media));
  const ssrc = pair?.media ?? media.ssrcs[0];
  const accepted: Accepted = {
    kind: media.kind,
    mid: media.mid,
    codec: { ...codec, feedback: codec.feedback.filter((f) => KNOWN_FEEDBACK.includes(f)) },
    extensions: media.extensions.filter((e) => KNOWN_EXTENSIONS[media.kind as "audio" | "video"].includes(e.uri)),
  };
  if (rtx && pair) {
    accepted.rtx = rtx;
    accepted.rtxSsrc = pair.rtx;
  }
  if (ssrc !== undefined) accepted.ssrc = ssrc;
  if (media.cname !== undefined) accepted.cname = media.cname;
  return accepted;
};

/** mediasoup's `rtpParameters` for `transport.produce`, from an accepted section. */
export const produceParameters = (a: Accepted) => {
  const numeric = (parameters: Record<string, string>) =>
    Object.fromEntries(Object.entries(parameters).map(([k, v]) => [k, /^\d+$/.test(v) && k !== "profile-level-id" ? Number(v) : v]));
  const codecs: object[] = [
    {
      mimeType: a.kind === "audio" ? "audio/opus" : "video/H264",
      payloadType: a.codec.payloadType,
      clockRate: a.codec.clockRate,
      ...(a.codec.channels ? { channels: a.codec.channels } : {}),
      parameters: numeric(a.codec.parameters),
      rtcpFeedback: a.codec.feedback.map((f) => {
        const [type, parameter] = f.split(" ");
        return parameter ? { type, parameter } : { type };
      }),
    },
  ];
  if (a.rtx) {
    codecs.push({ mimeType: "video/rtx", payloadType: a.rtx.payloadType, clockRate: a.rtx.clockRate, parameters: { apt: a.codec.payloadType } });
  }
  const encoding: Record<string, unknown> = {};
  if (a.ssrc !== undefined) encoding["ssrc"] = a.ssrc;
  if (a.rtxSsrc !== undefined) encoding["rtx"] = { ssrc: a.rtxSsrc };
  return {
    mid: a.mid,
    codecs,
    headerExtensions: a.extensions.map((e) => ({ uri: e.uri, id: e.id })),
    encodings: [encoding],
    rtcp: { ...(a.cname ? { cname: a.cname } : {}), reducedSize: true },
  };
};

export type AnswerTransport = {
  iceUfrag: string;
  icePwd: string;
  fingerprint: { algorithm: string; value: string };
  candidates: { foundation: string; priority: number; address: string; port: number; protocol: string }[];
};

/**
 * The SDP answer: every section of the offer in order, accepted ones as
 * recvonly and the rest rejected (port 0). mediasoup is ICE-lite.
 */
export const buildAnswer = (offer: Offer, accepted: (Accepted | undefined)[], transport: AnswerTransport): string => {
  const mids = offer.media.filter((_, i) => accepted[i]).map((m) => m.mid);
  const lines = [
    "v=0",
    `o=- ${Date.now()} 1 IN IP4 0.0.0.0`,
    "s=-",
    "t=0 0",
    `a=group:BUNDLE ${mids.join(" ")}`,
    "a=ice-lite",
    "a=msid-semantic: WMS *",
  ];
  offer.media.forEach((media, i) => {
    const a = accepted[i];
    if (!a) {
      lines.push(`m=${media.kind} 0 UDP/TLS/RTP/SAVPF ${media.codecs[0]?.payloadType ?? 0}`, "c=IN IP4 0.0.0.0", `a=mid:${media.mid}`, "a=inactive");
      return;
    }
    const payloads = [a.codec, ...(a.rtx ? [a.rtx] : [])];
    lines.push(
      `m=${a.kind} 9 UDP/TLS/RTP/SAVPF ${payloads.map((p) => p.payloadType).join(" ")}`,
      "c=IN IP4 0.0.0.0",
      "a=rtcp:9 IN IP4 0.0.0.0",
      `a=mid:${a.mid}`,
      `a=ice-ufrag:${transport.iceUfrag}`,
      `a=ice-pwd:${transport.icePwd}`,
      `a=fingerprint:${transport.fingerprint.algorithm} ${transport.fingerprint.value}`,
      `a=setup:${dtlsRoles(offer.setup).answerSetup}`,
      "a=recvonly",
      "a=rtcp-mux",
      "a=rtcp-rsize",
    );
    for (const p of payloads) {
      lines.push(`a=rtpmap:${p.payloadType} ${p.name === "h264" ? "H264" : p.name}/${p.clockRate}${p.channels ? `/${p.channels}` : ""}`);
      const fmtp = Object.entries(p.parameters).map(([k, v]) => `${k}=${v}`).join(";");
      if (fmtp) lines.push(`a=fmtp:${p.payloadType} ${fmtp}`);
      for (const f of p.feedback) lines.push(`a=rtcp-fb:${p.payloadType} ${f}`);
    }
    for (const e of a.extensions) lines.push(`a=extmap:${e.id} ${e.uri}`);
    for (const c of transport.candidates) {
      const tcp = c.protocol === "tcp" ? " tcptype passive" : "";
      lines.push(`a=candidate:${c.foundation} 1 ${c.protocol} ${c.priority} ${c.address} ${c.port} typ host${tcp}`);
    }
    lines.push("a=end-of-candidates");
  });
  return lines.join("\r\n") + "\r\n";
};
