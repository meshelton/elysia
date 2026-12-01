// Checks the pinned SDK's MicroVM operations against the live API: that each
// call is accepted and each answer decodes. It creates one real 1-vCPU
// MicroVM named `sc2-proof-sdk` and deletes it at the end.
//
//   node infra/scripts/microvm-sdk-check.ts <image>
import * as DigitalOcean from "@distilled.cloud/digitalocean";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { CredentialsLive } from "../src/digitalocean/Credentials.ts";
import { createBody } from "../src/digitalocean/MicroVm.ts";

const image = process.argv[2];
if (!image) throw new Error("usage: microvm-sdk-check.ts <image>");

const step = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>, show: (a: A) => unknown = () => "ok") =>
  effect.pipe(
    Effect.map((a) => (console.log(`${name}: ${JSON.stringify(show(a))}`), a as A | undefined)),
    Effect.catch((error: unknown) => {
      const e = error as { _tag?: string; status?: number; message?: string };
      console.log(`${name}: FAILED ${e._tag ?? ""} ${e.status ?? ""} ${e.message ?? ""}`.trim());
      return Effect.succeed(undefined as A | undefined);
    }),
  );

const program = Effect.gen(function* () {
  const created = yield* step(
    "createMicrovm",
    DigitalOcean.createMicrovm(
      createBody({ name: "sc2-proof-sdk", region: "mkc1", cpus: 1, image, idleTimeout: "1m", ownerTag: "sc2-proof-sdk" }),
    ),
    (r) => r.microvm.state,
  );
  if (!created) return;
  const id = created.microvm.id;
  yield* Effect.gen(function* () {
    for (let i = 0; i < 120; i++) {
      const live = yield* step("getMicrovm", DigitalOcean.getMicrovm({ microvm_id: id }), (r) => [
        r.microvm.state,
        r.microvm.urls?.[0]?.status,
      ]);
      if (live?.microvm.state !== "creating") break;
      yield* Effect.sleep("2 seconds");
    }
    yield* step("listMicrovms by tag", DigitalOcean.listMicrovms({ tag_name: "sc2-proof-sdk", region: "mkc1", per_page: 200 }), (r) =>
      r.microvms.map((m) => m.name),
    );
    const token = yield* step(
      "createMicrovmAccessToken",
      DigitalOcean.createMicrovmAccessToken({ microvm_id: id, name: "app" }),
      (r) => ({ id: r.access_token?.id, tokenType: typeof r.access_token?.token }),
    );
    yield* step("listMicrovmAccessTokens", DigitalOcean.listMicrovmAccessTokens({ microvm_id: id }), (r) =>
      r.access_tokens?.map((t) => t.name),
    );
    if (token?.access_token) {
      yield* step(
        "deleteMicrovmAccessToken",
        DigitalOcean.deleteMicrovmAccessToken({ microvm_id: id, token_id: token.access_token.id }),
      );
    }
    yield* step("updateMicrovm (rename)", DigitalOcean.updateMicrovm({ microvm_id: id, name: "sc2-proof-sdk-2" }), (r) => r.microvm?.name);
  }).pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        yield* step("deleteMicrovm", DigitalOcean.deleteMicrovm({ microvm_id: id }));
        yield* Effect.sleep("3 seconds");
        yield* step("getMicrovm after delete", DigitalOcean.getMicrovm({ microvm_id: id }), (r) => r.microvm.state);
      }),
    ),
  );
});

await Effect.runPromise(program.pipe(Effect.provide(Layer.mergeAll(CredentialsLive, FetchHttpClient.layer))));
