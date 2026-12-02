import * as DigitalOcean from "@distilled.cloud/digitalocean";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { changed, ignoreMissing, orUndefinedIfMissing, poll } from "./common.ts";
import type { Providers } from "./Providers.ts";

/**
 * A DigitalOcean MicroVM: one container image in a small VM that pauses when
 * idle and resumes on the next request to its HTTPS endpoint. A public
 * preview, in MKC1 only. See docs/spikes/microvm-renderer.md.
 */
export interface MicroVmProps {
  /** Unique among the account's MicroVMs in the region. With `ownerTag`, it is how the stack finds its MicroVM again. */
  name: string;
  /** Only `mkc1` during the preview. */
  region: string;
  /** vCPUs: 1, 2, 4, 8 or 16. Memory follows at 2 GiB a vCPU; the API takes no other pairing. */
  cpus: number;
  /** A `linux/amd64` image: a public one, or one in the account's container registry. */
  image: string;
  /** The port the container serves HTTP on. Defaults to 8080. */
  httpPort?: number;
  /** How long without traffic before it pauses, e.g. `1m`. DigitalOcean's default is `5m`. */
  idleTimeout?: string;
  /** Passed to the container when it starts. The API never returns these. */
  environment?: Record<string, string>;
  /**
   * A tag only this stack uses. A MicroVM is only ever looked up by name
   * among MicroVMs carrying this tag, so others in the account are never matched.
   */
  ownerTag: string;
  /** Name of the access token made for callers. Defaults to `app`. */
  tokenName?: string;
  /**
   * Never sent to DigitalOcean and never compared. Passing another
   * resource's output here makes the MicroVM wait for that resource: the
   * image has to be in the registry before a MicroVM can be created from it.
   */
  after?: unknown;
}

export interface MicroVmAttributes {
  id: string;
  name: string;
  /** `<id>.<region>.microvm.ondigitalocean.com`. It follows the id, so it survives a rename and changes on a replace. */
  hostname: string;
  /** `https://<hostname>`. */
  url: string;
  accessTokenId: string;
  /**
   * A token that can call this MicroVM's endpoint and nothing else. Only
   * returned when it is created, so it is kept in the stack's state.
   */
  accessToken: Redacted.Redacted<string>;
}

export type MicroVm = Resource<"DigitalOcean.MicroVm", MicroVmProps, MicroVmAttributes, never, Providers>;
export const MicroVm = Resource<MicroVm>("DigitalOcean.MicroVm");

/** The MicroVM is not serving yet, or not gone yet. */
export class MicroVmNotReady extends Error {
  readonly _tag = "MicroVmNotReady";
}

/** The MicroVM reached the `failed` state, which cannot be recovered. */
export class MicroVmFailed extends Error {
  readonly _tag = "MicroVmFailed";
}

/** Polling intervals; tests shorten them. */
export interface MicroVmProviderOptions {
  microVmPollMs?: number;
  microVmPolls?: number;
}

/** MiB of memory for a vCPU count. Every size on offer is 2 GiB a vCPU. */
export const memoryFor = (cpus: number): number => cpus * 2048;

/** What a create request carries, as the API's body. */
export const createBody = (props: MicroVmProps): DigitalOcean.CreateMicrovmRequest => ({
  name: props.name,
  region: props.region,
  size: { cpu: props.cpus, memory: memoryFor(props.cpus) },
  source: { oci_ref: props.image },
  http_port: props.httpPort ?? 8080,
  ...(props.idleTimeout ? { auto_pause: { idle_timeout: props.idleTimeout } } : {}),
  ...(props.environment ? { environment: props.environment } : {}),
  tags: [props.ownerTag],
});

/**
 * Everything but the name is fixed when a MicroVM is created. The API
 * documents an in-place change of the idle timeout too, but the pinned SDK's
 * update has no field for it, so it replaces as well.
 */
const REPLACE_ON = [
  "region",
  "cpus",
  "image",
  "httpPort",
  "idleTimeout",
  "environment",
  "ownerTag",
  "tokenName",
] as const;

const gone = (vm: DigitalOcean.MicrovmOutput | undefined): boolean =>
  !vm || vm.state === "terminating" || vm.state === "terminated";

const endpoint = (vm: DigitalOcean.MicrovmOutput): string | undefined => {
  const url = vm.urls?.find((u) => u.default);
  return url?.status === "ACTIVE" && url.hostname ? url.hostname : undefined;
};

export const MicroVmProvider = (options: MicroVmProviderOptions = {}) => {
  const polling = poll(options.microVmPollMs ?? 2000, options.microVmPolls ?? 150);
  const notReady = (error: unknown) => error instanceof MicroVmNotReady;

  const get = (id: string) =>
    orUndefinedIfMissing(DigitalOcean.getMicrovm({ microvm_id: id })).pipe(
      Effect.map((r) => (gone(r?.microvm) ? undefined : r?.microvm)),
    );

  /** Makes the callers' token, replacing one of the same name whose value was lost. */
  const createToken = Effect.fn(function* (id: string, name: string) {
    const existing = yield* DigitalOcean.listMicrovmAccessTokens({ microvm_id: id });
    for (const token of existing.access_tokens ?? []) {
      if (token.name === name) {
        yield* ignoreMissing(DigitalOcean.deleteMicrovmAccessToken({ microvm_id: id, token_id: token.id }));
      }
    }
    const { access_token: token } = yield* DigitalOcean.createMicrovmAccessToken({ microvm_id: id, name });
    if (!token) return yield* Effect.die(new Error("DigitalOcean returned no access token"));
    return {
      accessTokenId: token.id,
      accessToken: typeof token.token === "string" ? Redacted.make(token.token) : token.token,
    };
  });

  /** Deletes a MicroVM and waits until its name and memory are free again. */
  const remove = Effect.fn(function* (id: string) {
    // A MicroVM that is still being created refuses the delete with a 400.
    yield* get(id).pipe(
      Effect.flatMap((live) =>
        live?.state === "creating"
          ? Effect.fail(new MicroVmNotReady(`MicroVM ${id} is still being created`))
          : Effect.void,
      ),
      Effect.retry({ ...polling, while: notReady }),
    );
    // Deleting it revokes its access tokens.
    yield* ignoreMissing(DigitalOcean.deleteMicrovm({ microvm_id: id }));
    yield* get(id).pipe(
      Effect.flatMap((live) =>
        live ? Effect.fail(new MicroVmNotReady(`MicroVM ${id} still exists`)) : Effect.void,
      ),
      Effect.retry({ ...polling, while: notReady }),
    );
  });

  return Provider.succeed(
    MicroVm,
    MicroVm.Provider.of({
      stables: ["id", "hostname", "url", "accessTokenId", "accessToken"],
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, olds }) {
        // The old one goes first: names are unique in the region, and the
        // account's memory quota may not hold both at once.
        const next = news as MicroVmProps;
        if (REPLACE_ON.some((field) => changed(next[field], olds[field]))) {
          return { action: "replace", deleteFirst: true } as const;
        }
        return undefined;
      }),
      reconcile: Effect.fn(function* ({ news, output }) {
        let vm = output ? yield* get(output.id) : undefined;
        if (!vm) {
          const tagged = yield* DigitalOcean.listMicrovms({
            tag_name: news.ownerTag,
            region: news.region,
            per_page: 200,
          });
          vm = tagged.microvms.find((m) => m.name === news.name && !gone(m));
        }
        // A failed MicroVM cannot be recovered, and it holds the name.
        if (vm?.state === "failed") {
          yield* remove(vm.id);
          vm = undefined;
        }
        if (!vm) vm = (yield* DigitalOcean.createMicrovm(createBody(news))).microvm;
        const id = vm.id;

        if (vm.name !== news.name) {
          yield* DigitalOcean.updateMicrovm({ microvm_id: id, name: news.name });
        }

        // Creation is asynchronous: wait until it serves. A paused MicroVM
        // counts, since a request resumes it.
        const hostname = yield* get(id).pipe(
          Effect.flatMap((live): Effect.Effect<string, MicroVmFailed | MicroVmNotReady> => {
            if (live?.state === "failed") {
              return Effect.fail(new MicroVmFailed(`MicroVM ${id} failed: ${live.failure_reason ?? "no reason given"}`));
            }
            const host = live && (live.state === "running" || live.state === "paused") ? endpoint(live) : undefined;
            return host
              ? Effect.succeed(host)
              : Effect.fail(new MicroVmNotReady(`MicroVM ${id} is ${live?.state ?? "missing"}`));
          }),
          Effect.retry({ ...polling, while: notReady }),
        );

        // The token belongs to the MicroVM, so the stored one is only good
        // while the id is unchanged.
        const token =
          output && output.id === id
            ? { accessTokenId: output.accessTokenId, accessToken: output.accessToken }
            : yield* createToken(id, news.tokenName ?? "app");
        return { id, name: news.name, hostname, url: `https://${hostname}`, ...token };
      }),
      delete: Effect.fn(function* ({ output }) {
        yield* remove(output.id);
      }),
    }),
  );
};
