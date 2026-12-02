/**
 * Entry point of the renderer container. Settings, all optional:
 *
 *   PORT                 default 8080
 *   RENDER_WARM_MB       megabytes of filler kept in the page cache (see warm.ts); 0 or unset is off
 *   RENDER_TOKEN         require `Authorization: Bearer <this>` on every request. Leave unset in a
 *                        MicroVM, whose endpoint checks the caller before a request arrives.
 *   RENDER_ALLOW_LOCAL   "1" also accepts plain HTTP links and local paths (local development)
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeServer } from "./server.ts";
import { prepareWarmFile } from "./warm.ts";

const port = Number(process.env.PORT ?? 8080);
const warmMegabytes = Number(process.env.RENDER_WARM_MB ?? 0);
const warmFilePath = warmMegabytes > 0 ? join(tmpdir(), "renderer-warm") : undefined;

const server = makeServer({
  allowLocalSources: process.env.RENDER_ALLOW_LOCAL === "1",
  ...(process.env.RENDER_TOKEN ? { token: process.env.RENDER_TOKEN } : {}),
  ...(warmFilePath ? { warmFilePath } : {}),
});
// A render outlasts Node's default five-minute request timeout.
server.requestTimeout = 0;
server.listen(port, "0.0.0.0", () => console.log(`renderer listening on ${port}`));

if (warmFilePath) {
  prepareWarmFile({ path: warmFilePath, megabytes: warmMegabytes }).then(
    () => console.log(`holding ${warmMegabytes} MB in the page cache`),
    (error) => console.error("could not prepare the warm file", error),
  );
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
