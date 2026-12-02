import { describe, expect, it } from "vitest";
import { initOf, piecesInRange, withoutInit } from "../src/liveFiles.ts";
import { GapWatcher } from "../src/packetLog.ts";
import { inOrder, senderReports, timestampZeroOnPublisherClock, timestampZeroOnRelayClock } from "../src/packets.ts";
import { fileHeader, isRtcp, type PcapRecord, readRecords, RECORD_OVERHEAD, senderReport, writeRecord } from "../src/pcap.ts";
import { accept, buildAnswer, dtlsRoles, parseOffer, produceParameters } from "../src/sdp.ts";

const rtp = (sequence: number, timestamp: number, size = 20): Buffer => {
  const b = Buffer.alloc(size);
  b[0] = 0x80;
  b[1] = 105;
  b.writeUInt16BE(sequence & 0xffff, 2);
  b.writeUInt32BE(timestamp >>> 0, 4);
  return b;
};
const record = (timeMicros: number, payload: Buffer, port = 5002): PcapRecord => ({ timeMicros, port, payload });

describe("pcap", () => {
  it("round-trips records, and a file cut mid-record keeps the whole ones", () => {
    const file = Buffer.alloc(24 + 2 * (RECORD_OVERHEAD + 20));
    fileHeader().copy(file, 0);
    let at = writeRecord(file, 24, 1_796_188_128_587_361, 5002, rtp(7, 1000));
    at = writeRecord(file, at, 1_796_188_128_600_000, 5004, rtp(8, 2000));
    expect(at).toBe(file.length);
    const read = readRecords(file);
    expect(read.map((r) => [r.timeMicros, r.port, r.payload.readUInt16BE(2)])).toEqual([
      [1_796_188_128_587_361, 5002, 7],
      [1_796_188_128_600_000, 5004, 8],
    ]);
    expect(readRecords(file.subarray(0, file.length - 5))).toHaveLength(1);
  });

  it("writes sender reports that read back, and tells RTCP from RTP", () => {
    const sr = senderReport({ ssrc: 42, ntpSec: 2208988800 + 100, ntpFrac: 2 ** 31, rtpTs: 90000, packetCount: 1, octetCount: 2 });
    expect(isRtcp(sr)).toBe(true);
    expect(isRtcp(rtp(1, 1))).toBe(false);
    expect(senderReports([record(5, sr)])).toEqual([{ arrivalMicros: 5, ssrc: 42, ntpMicros: 100_500_000, rtpTimestamp: 90000 }]);
  });
});

describe("packets in order", () => {
  it("moves a late packet to its place, drops a duplicate, counts a hole", () => {
    const records = [0, 1, 3, 4, 2, 4, 6].map((n, i) => record(i * 1000, rtp(n, n * 3000)));
    const { packets, reordered, duplicates, missing } = inOrder(records);
    expect(packets.map((p) => p.sequence)).toEqual([0, 1, 2, 3, 4, 6]);
    expect({ reordered, duplicates, missing }).toEqual({ reordered: 1, duplicates: 1, missing: 1 });
  });

  it("unwraps sequence numbers and timestamps past their limits", () => {
    const records = [65534, 65535, 0, 1].map((n, i) => record(i, rtp(n, 2 ** 32 - 6000 + i * 3000)));
    const { packets } = inOrder(records);
    expect(packets.map((p) => p.sequence)).toEqual([65534, 65535, 65536, 65537]);
    expect(packets.map((p) => p.timestamp - packets[0]!.timestamp)).toEqual([0, 3000, 6000, 9000]);
  });

  it("places RTP time on the relay's clock by the least delayed packets", () => {
    // 50 packets a second; each delayed 10 ms, a few delayed much more.
    const records = Array.from({ length: 200 }, (_, n) => record(1_000_000 + n * 20_000 + 10_000 + (n % 7 === 0 ? 80_000 : 0), rtp(n, n * 960)));
    const { packets } = inOrder(records);
    expect(timestampZeroOnRelayClock(packets, 48000)).toBe(1_010_000);
  });

  it("places RTP time on the publisher's clock from sender reports", () => {
    const { packets } = inOrder([record(0, rtp(0, 90000)), record(1, rtp(1, 93000))]);
    const reports = [{ arrivalMicros: 0, ssrc: 1, ntpMicros: 50_000_000, rtpTimestamp: 180000 }];
    // Timestamp 180000 is 2 s of video clock, so timestamp zero was at 48 s.
    expect(timestampZeroOnPublisherClock(reports, packets, 90000)).toBe(48_000_000);
    expect(timestampZeroOnPublisherClock([], packets, 90000)).toBeUndefined();
  });
});

describe("GapWatcher", () => {
  it("asks for a keyframe only when a hole stays open, and not too often", () => {
    const watcher = new GapWatcher(400, 1000);
    expect(watcher.add(1, 0)).toBe(false);
    expect(watcher.add(3, 10)).toBe(false); // 2 is missing, but may still come
    expect(watcher.add(2, 50)).toBe(false); // it came: resent after a NACK
    expect(watcher.late).toBe(1);
    expect(watcher.add(6, 100)).toBe(false); // 4 and 5 missing
    expect(watcher.add(7, 300)).toBe(false);
    expect(watcher.add(8, 600)).toBe(true); // 500 ms later they are lost
    expect(watcher.lost).toBe(2);
    expect(watcher.add(10, 700)).toBe(false);
    expect(watcher.add(11, 1200)).toBe(false); // lost again, but asked 600 ms ago
    expect(watcher.add(13, 1300)).toBe(false);
    expect(watcher.add(14, 1800)).toBe(true);
  });

  it("survives the sequence number wrapping", () => {
    const watcher = new GapWatcher(400, 1000);
    for (const [i, n] of [65534, 65535, 0, 1].entries()) expect(watcher.add(n, i)).toBe(false);
    expect(watcher.lost).toBe(0);
  });
});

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

describe("the live recorder's pieces", () => {
  const box = (type: string, bytes: number): Buffer => {
    const b = Buffer.alloc(bytes, type.charCodeAt(0));
    b.writeUInt32BE(bytes, 0);
    b.write(type, 4, "latin1");
    return b;
  };
  const piece = Buffer.concat([box("ftyp", 24), box("moov", 600), box("moof", 100), box("mdat", 5000)]);

  it("splits a piece into its init boxes and its fragment", () => {
    expect(initOf(piece).length).toBe(624);
    expect(withoutInit(piece).length).toBe(5100);
    expect(withoutInit(piece).toString("latin1", 4, 8)).toBe("moof");
  });

  it("finds the pieces that overlap a time range, each running until the next starts", () => {
    const at = (seconds: number, part = 1) => ({ key: `live/room/track/${part}/0000${seconds}.m4s`, init: false, pts: seconds * 1e9, duration: 2e9, bytes: 1 });
    const pieces = [at(10), at(12), at(14), at(20, 2), at(22, 2)];
    expect(piecesInRange(pieces, 13, 14.5).map((p) => p.pts! / 1e9)).toEqual([12, 14]);
    // The last piece of a part ends by its own length, not at the next part's start.
    expect(piecesInRange(pieces, 17, 19)).toEqual([]);
    expect(piecesInRange(pieces, 15.5, 21).map((p) => p.pts! / 1e9)).toEqual([14, 20]);
  });
});
