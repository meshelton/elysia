// Shared by the vision tests: whether they can run at all, and small tools.
import { spawnSync } from "node:child_process";
import { createReadStream, statSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { addonBuilt, BUILD_COMMAND } from "../src/index.ts";

export const hasAddon = addonBuilt();
export const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

/**
 * Put in a `describe` name, so a skipped block says why in the test report.
 * `pnpm check` passes without the addon; these tests then show as skipped.
 */
export const needs = (what: { ffmpeg?: boolean } = {}): string =>
  !hasAddon
    ? ` [SKIPPED: the vision addon is not built; run ${BUILD_COMMAND}]`
    : what.ffmpeg && !hasFfmpeg
      ? " [SKIPPED: ffmpeg is not installed]"
      : "";

export const collect = async <T>(items: AsyncIterable<T>): Promise<T[]> => {
  const all: T[] = [];
  for await (const item of items) all.push(item);
  return all;
};

/** True while some process has `text` on its command line (ffmpeg has its input's path there). */
export const processRunning = (text: string): boolean => spawnSync("pgrep", ["-f", text]).status === 0;

/**
 * Serves local files over HTTP with Range requests, the way a presigned
 * bucket link behaves. `/missing` answers 404.
 */
export const serveFiles = async (files: Readonly<Record<string, string>>) => {
  let requests = 0;
  const server = http.createServer((request, response) => {
    requests += 1;
    const path = files[new URL(request.url ?? "/", "http://x").pathname];
    if (!path) {
      response.writeHead(404).end("not found");
      return;
    }
    const size = statSync(path).size;
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
    if (range) {
      const from = Number(range[1]);
      const to = range[2] ? Number(range[2]) : size - 1;
      response.writeHead(206, {
        "content-type": "video/mp4",
        "accept-ranges": "bytes",
        "content-range": `bytes ${from}-${to}/${size}`,
        "content-length": to - from + 1,
      });
      createReadStream(path, { start: from, end: to }).pipe(response);
    } else {
      response.writeHead(200, { "content-type": "video/mp4", "accept-ranges": "bytes", "content-length": size });
      createReadStream(path).pipe(response);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests: () => requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

/** `kind@at` for each observation, optionally only some kinds: short enough to compare whole lists. */
export const brief = (observations: ReadonlyArray<{ kind: string; at: number }>, kinds?: ReadonlyArray<string>): string[] =>
  observations.filter((o) => !kinds || kinds.includes(o.kind)).map((o) => `${o.kind}@${o.at}`);
