/**
 * A throwaway Postgres for tests: one Docker container per test run, one
 * fresh database per test file.
 *
 *   // vitest.config.ts: globalSetup: ["apps/server/src/testing/postgresSetup.ts"]
 *   const { url } = await freshDatabase();
 *   const layer = PgClient.layer({ url: Redacted.make(url) });
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const IMAGE = "postgres:17-alpine";
const PASSWORD = "test";
/** Set by the global setup; read by test files in the worker processes. */
const ENV = "SMASH_CLIPS_TEST_POSTGRES";

const docker = (...args: string[]) =>
  // The local engine, never a remote server a deploy may have left selected.
  execFileSync("docker", ["--context", "default", ...args], { encoding: "utf8" }).trim();

/** Start the container and wait until it accepts connections. Returns how to stop it. */
export const startPostgres = (): { adminUrl: string; stop: () => void } => {
  const name = `smash-clips-test-${randomBytes(4).toString("hex")}`;
  docker(
    "run", "--rm", "-d", "--name", name,
    "-e", `POSTGRES_PASSWORD=${PASSWORD}`,
    "-p", "127.0.0.1::5432",
    // Tests do not need durability, and this makes them several times faster.
    IMAGE, "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off",
    // Every test file runs at once, and each server in each of them holds a
    // handful of connections. The default hundred is not enough for them all.
    "-c", "max_connections=400",
  );
  const stop = () => {
    try {
      docker("rm", "-f", name);
    } catch {
      // Already gone.
    }
  };
  try {
    const port = docker("port", name, "5432/tcp").split("\n")[0]!.split(":").pop();
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        // Twice in a row: the image restarts Postgres once while initializing.
        docker("exec", name, "pg_isready", "-U", "postgres", "-h", "127.0.0.1");
        execFileSync("sleep", ["0.5"]);
        docker("exec", name, "psql", "-U", "postgres", "-h", "127.0.0.1", "-c", "select 1");
        break;
      } catch {
        if (Date.now() > deadline) throw new Error("Postgres did not start within 60 seconds");
        execFileSync("sleep", ["0.5"]);
      }
    }
    const adminUrl = `postgres://postgres:${PASSWORD}@127.0.0.1:${port}/postgres`;
    process.env[ENV] = JSON.stringify({ name, adminUrl });
    return { adminUrl, stop };
  } catch (error) {
    stop();
    throw error;
  }
};

/** A new, empty database in the running container. */
export const freshDatabase = (): { url: string; name: string } => {
  const raw = process.env[ENV];
  if (!raw) throw new Error("test Postgres is not running: add postgresSetup.ts to vitest's globalSetup");
  const { name: container, adminUrl } = JSON.parse(raw) as { name: string; adminUrl: string };
  const database = `t_${randomBytes(6).toString("hex")}`;
  docker("exec", container, "psql", "-U", "postgres", "-h", "127.0.0.1", "-c", `create database ${database}`);
  return { url: adminUrl.replace(/\/postgres$/, `/${database}`), name: database };
};
