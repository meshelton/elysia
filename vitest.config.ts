import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["{apps,packages,infra}/**/test/**/*.test.{ts,tsx}"],
    // React component tests name their environment at the top of the file:
    //   // @vitest-environment jsdom
    // One throwaway Postgres container for the whole run (apps/server tests).
    globalSetup: ["apps/server/src/testing/postgresSetup.ts"],
  },
});
