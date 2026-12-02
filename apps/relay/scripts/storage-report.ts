// What is in the bucket for a room, read from the bucket alone: the live
// recorder's pieces per track and part with the wall-clock span they cover, and
// the packet log's span. Used after the crash tests to say exactly what was lost.
//
//   node scripts/storage-report.ts <room>
import { readRecords } from "../src/pcap.ts";
import { getObject, listObjects, s3ConfigFromEnv } from "../src/s3.ts";

const room = process.argv[2]!;
const s3 = s3ConfigFromEnv();
const clock = (unixSeconds: number) => new Date(unixSeconds * 1000).toISOString().slice(11, 23);

/** The time of the first sample in a piece: the fragment's decode time over the track's timescale. */
const pieceTimes = (piece: Buffer): { start: number; duration: number } | undefined => {
  let timescale = 0;
  let start: number | undefined;
  let duration = 0;
  const walk = (from: number, to: number) => {
    let at = from;
    while (at + 8 <= to) {
      const size = piece.readUInt32BE(at);
      const type = piece.toString("latin1", at + 4, at + 8);
      if (size < 8) return;
      if (["moov", "trak", "mdia", "moof", "traf"].includes(type)) walk(at + 8, at + size);
      if (type === "mdhd") timescale = piece[at + 8] === 1 ? piece.readUInt32BE(at + 28) : piece.readUInt32BE(at + 20);
      if (type === "tfdt" && start === undefined) start = piece[at + 8] === 1 ? Number(piece.readBigUInt64BE(at + 12)) : piece.readUInt32BE(at + 12);
      if (type === "trun") {
        // Sum the sample durations when the fragment lists them.
        const flags = piece.readUInt32BE(at + 8) & 0xffffff;
        const count = piece.readUInt32BE(at + 12);
        let p = at + 16 + (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0);
        const per = (flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
        if (flags & 0x100) for (let i = 0; i < count; i++, p += per) duration += piece.readUInt32BE(p);
      }
      at += size;
    }
  };
  walk(0, piece.length);
  return start === undefined || timescale === 0 ? undefined : { start: start / timescale, duration: duration / timescale };
};

console.log(`live recorder, room ${room}:`);
const live = await listObjects(s3, `live/${room}/`);
const groups = new Map<string, string[]>();
for (const object of live) {
  const [, , track, part, name] = object.key.split("/");
  if (!name || name === "00000.m4s") continue;
  const group = `${track!.slice(0, 8)} part ${part}`;
  groups.set(group, [...(groups.get(group) ?? []), object.key]);
}
for (const [group, keys] of groups) {
  const first = pieceTimes(await getObject(s3, keys[0]!));
  const last = pieceTimes(await getObject(s3, keys.at(-1)!));
  if (!first || !last) continue;
  console.log(`  ${group}: ${String(keys.length).padStart(3)} pieces, ${clock(first.start)} to ${clock(last.start + last.duration)}`);
}

const pcap = (await listObjects(s3, `raw/${room}/pcap/`)).filter((o) => o.key.endsWith(".pcap"));
if (pcap.length > 0) {
  const first = readRecords(await getObject(s3, pcap[0]!.key));
  const last = readRecords(await getObject(s3, pcap.at(-1)!.key));
  const megabytes = pcap.reduce((n, o) => n + o.size, 0) / 1e6;
  console.log(`packet log: ${pcap.length} pieces, ${megabytes.toFixed(1)} MB, ${clock(first[0]!.timeMicros / 1e6)} to ${clock(last.at(-1)!.timeMicros / 1e6)}`);
}
