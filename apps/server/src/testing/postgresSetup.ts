/** Vitest global setup: one Postgres container for the whole run. */
import { startPostgres } from "./postgres.ts";

export default function setup() {
  const { stop } = startPostgres();
  return stop;
}
