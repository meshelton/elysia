// Shared by the spike scripts: where generated recordings are kept, and
// small measuring tools.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { dirname, join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { addonBuilt, BUILD_COMMAND, makeTestMedia } from "../src/index.ts";
import type { TestMedia, TestMediaEncoding } from "../src/index.ts";

/** Git-ignored, on disk (not /tmp, which is memory on many machines). */
export const spikeDir = join(dirname(fileURLToPath(import.meta.url)), "..", ".spike");

export const requireAddon = () => {
  if (!addonBuilt()) {
    console.error(`The vision addon is not built. Run: ${BUILD_COMMAND}`);
    process.exit(1);
  }
};

/** The machine and how busy it is: other work on it disturbs these numbers. */
export const machineLine = (): string => {
  const load = loadavg().map((n) => n.toFixed(2)).join(" ");
  return `${cpus()[0]?.model.trim()}, ${cpus().length} threads, node ${process.version}, load average ${load}`;
};

/** Makes the recording once and keeps it for later runs. */
export const cached = async (name: string, media: TestMedia, encoding: TestMediaEncoding = {}): Promise<string> => {
  mkdirSync(spikeDir, { recursive: true });
  const path = join(spikeDir, name);
  if (!existsSync(path)) {
    process.stderr.write(`  making ${name} ...\n`);
    const partial = join(spikeDir, `partial-${name}`);
    await makeTestMedia(partial, media, encoding);
    spawnSync("mv", [partial, path]);
  }
  return path;
};

/** `times` copies of a recording joined end to end without re-encoding. */
export const repeated = (name: string, source: string, times: number): string => {
  const path = join(spikeDir, name);
  if (existsSync(path)) return path;
  process.stderr.write(`  making ${name} ...\n`);
  const list = join(spikeDir, `${name}.txt`);
  writeFileSync(list, `file '${source}'\n`.repeat(times));
  const partial = join(spikeDir, `partial-${name}`);
  const made = spawnSync("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", partial]);
  if (made.status !== 0) throw new Error(`could not join ${name}: ${made.stderr.toString()}`);
  spawnSync("mv", [partial, path]);
  return path;
};

/**
 * Watches this process's event loop. `delay` is how late a 1 ms timer fired:
 * what a request to an API in this process would have waited.
 */
export const watchLoop = () => {
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  const cpu = process.cpuUsage();
  const began = performance.now();
  return () => {
    histogram.disable();
    const used = process.cpuUsage(cpu);
    const ms = (ns: number) => Math.max(0, ns / 1e6 - 1);
    return {
      seconds: (performance.now() - began) / 1000,
      p50: ms(histogram.percentile(50)),
      p99: ms(histogram.percentile(99)),
      max: ms(histogram.max),
      /** CPU seconds this process used (every thread), per second of wall time. */
      cpu: (used.user + used.system) / 1e3 / (performance.now() - began),
    };
  };
};

/** Resident memory of a process in MB, from /proc (Linux): now, or the most it has ever been. */
export const rssMb = (pid: number | "self" = "self", peak = false): number => {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    return Number(new RegExp(`${peak ? "VmHWM" : "VmRSS"}:\\s+(\\d+)`).exec(status)?.[1] ?? 0) / 1e3;
  } catch {
    return 0;
  }
};

/** A plain text table. */
export const table = (rows: ReadonlyArray<ReadonlyArray<string | number>>): string => {
  const cells = rows.map((row) => row.map((cell) => (typeof cell === "number" ? fixed(cell) : cell)));
  const widths = cells[0]!.map((_, column) => Math.max(...cells.map((row) => row[column]!.length)));
  const line = (row: string[]) => "| " + row.map((cell, column) => cell.padEnd(widths[column]!)).join(" | ") + " |";
  return [line(cells[0]!), "|" + widths.map((w) => "-".repeat(w + 2)).join("|") + "|", ...cells.slice(1).map(line)].join("\n");
};

export const fixed = (n: number): string => (Number.isInteger(n) ? String(n) : Math.abs(n) >= 100 ? n.toFixed(0) : Math.abs(n) >= 10 ? n.toFixed(1) : n.toFixed(2));
