import { describe, expect, it } from "vitest";
import { accept, buildAnswer, dtlsRoles, parseOffer, produceParameters } from "../src/sdp.ts";

// What ffmpeg 9.1's WHIP output sends (shortened to the lines that matter).
const FFMPEG_OFFER = [
  "v=0",
  "o=FFmpeg 4489045141692799359 2 IN IP4 127.0.0.1",
  "s=FFmpegPublishSession",
  "t=0 0",
  "a=group:BUNDLE 0 1",
  "a=extmap-allow-mixed",
  "a=msid-semantic: WMS",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111",
  "c=IN IP4 0.0.0.0",
  "a=ice-ufrag:abcd",
  "a=ice-pwd:0123456789abcdef0123456789abcdef",
  "a=fingerprint:sha-256 aa:bb:cc",
  "a=setup:passive",
  "a=mid:0",
  "a=sendonly",
  "a=rtcp-mux",
  "a=rtpmap:111 opus/48000/2",
  "a=ssrc:1001 cname:ff",
  "m=video 9 UDP/TLS/RTP/SAVPF 106 105",
  "c=IN IP4 0.0.0.0",
  "a=ice-ufrag:abcd",
  "a=ice-pwd:0123456789abcdef0123456789abcdef",
  "a=fingerprint:sha-256 aa:bb:cc",
  "a=setup:passive",
  "a=mid:1",
  "a=sendonly",
  "a=rtcp-mux",
  "a=rtcp-fb:106 nack",
  "a=rtpmap:106 H264/90000",
  "a=fmtp:106 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=64002a",
  "a=rtpmap:105 rtx/90000",
  "a=fmtp:105 apt=106",
  "a=ssrc-group:FID 2002 2003",
  "a=ssrc:2002 cname:ff",
  "a=ssrc:2003 cname:ff",
  "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
  "a=mid:2",
  "",
].join("\r\n");

describe("SDP for WHIP", () => {
  const offer = parseOffer(FFMPEG_OFFER);
  const accepted = offer.media.map(accept);

  it("reads ICE, DTLS and each media section", () => {
    expect(offer.iceUfrag).toBe("abcd");
    expect(offer.fingerprint).toEqual({ algorithm: "sha-256", value: "AA:BB:CC" });
    expect(offer.setup).toBe("passive");
    expect(offer.media.map((m) => [m.kind, m.mid, m.ssrcs])).toEqual([
      ["audio", "0", [1001]],
      ["video", "1", [2002, 2003]],
      ["application", "2", []],
    ]);
  });

  it("takes Opus and H.264 with its RTX, and nothing else", () => {
    expect(accepted.map((a) => a?.codec.name)).toEqual(["opus", "h264", undefined]);
    expect(accepted[1]).toMatchObject({ ssrc: 2002, rtxSsrc: 2003, rtx: { payloadType: 105 } });
  });

  it("builds mediasoup's produce parameters", () => {
    expect(produceParameters(accepted[1]!)).toEqual({
      mid: "1",
      codecs: [
        { mimeType: "video/H264", payloadType: 106, clockRate: 90000, parameters: { "level-asymmetry-allowed": 1, "packetization-mode": 1, "profile-level-id": "64002a" }, rtcpFeedback: [{ type: "nack" }] },
        { mimeType: "video/rtx", payloadType: 105, clockRate: 90000, parameters: { apt: 106 } },
      ],
      headerExtensions: [],
      encodings: [{ ssrc: 2002, rtx: { ssrc: 2003 } }],
      rtcp: { cname: "ff", reducedSize: true },
    });
  });

  it("plays whichever DTLS role the publisher leaves us", () => {
    expect(dtlsRoles("passive")).toEqual({ publisher: "server", answerSetup: "active" });
    expect(dtlsRoles("actpass")).toEqual({ publisher: "client", answerSetup: "passive" });
  });

  it("answers every section in order, rejecting what it did not take", () => {
    const answer = buildAnswer(offer, accepted, {
      iceUfrag: "srv",
      icePwd: "pwd",
      fingerprint: { algorithm: "sha-256", value: "11:22" },
      candidates: [{ foundation: "udpcandidate", priority: 1076302079, address: "127.0.0.1", port: 44444, protocol: "udp" }],
    });
    expect(answer).toContain("a=group:BUNDLE 0 1\r\n");
    expect(answer).toContain("a=ice-lite\r\n");
    expect(answer).toContain("m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n");
    expect(answer).toContain("m=video 9 UDP/TLS/RTP/SAVPF 106 105\r\n");
    expect(answer).toContain("a=setup:active\r\n");
    expect(answer).toContain("a=candidate:udpcandidate 1 udp 1076302079 127.0.0.1 44444 typ host\r\n");
    expect(answer).toContain("m=application 0 ");
    expect(answer.match(/^m=/gm)).toHaveLength(3);
  });
});
