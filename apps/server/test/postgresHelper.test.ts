import * as PgClient from "@effect/sql-pg/PgClient";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { SqlClient } from "effect/sql/SqlClient";
import { expect, it } from "vitest";
import { freshDatabase } from "../src/testing/postgres.ts";

it("gives each caller its own empty database", async () => {
  const query = (url: string, statement: "create" | "count") =>
    Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        if (statement === "create") {
          yield* sql`create table things (id int)`;
          yield* sql`insert into things values (1)`;
        }
        const rows = yield* sql<{ n: number }>`select count(*)::int as n from information_schema.tables where table_name = 'things'`;
        return rows[0]!.n;
      }).pipe(Effect.provide(PgClient.layer({ url: Redacted.make(url) }))),
    );
  const first = freshDatabase();
  const second = freshDatabase();
  expect(first.url).not.toBe(second.url);
  expect(await query(first.url, "create")).toBe(1);
  expect(await query(second.url, "count")).toBe(0);
});
