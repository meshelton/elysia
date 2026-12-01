import * as DigitalOcean from "@distilled.cloud/digitalocean";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { ignoreMissing, orUndefinedIfMissing } from "./common.ts";
import type { Providers } from "./Providers.ts";

export interface SshKeyProps {
  /** Name shown in the DigitalOcean control panel. */
  name: string;
  /** The whole public key line, e.g. `ssh-ed25519 AAAA… comment`. */
  publicKey: string;
}

export interface SshKeyAttributes {
  id: number;
  fingerprint: string;
  name: string;
  /**
   * False when the account already had this public key. DigitalOcean rejects
   * a second copy of a key, so the stack uses the existing one, never renames
   * it and never deletes it.
   */
  owned: boolean;
}

export type SshKey = Resource<"DigitalOcean.SshKey", SshKeyProps, SshKeyAttributes, never, Providers>;
export const SshKey = Resource<SshKey>("DigitalOcean.SshKey");

/** Key type and body, without the trailing comment. */
export const keyBody = (publicKey: string): string => publicKey.trim().split(/\s+/).slice(0, 2).join(" ");

export const SshKeyProvider = () =>
  Provider.succeed(
    SshKey,
    SshKey.Provider.of({
      stables: ["id", "fingerprint"],
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, olds }) {
        const next = news as SshKeyProps;
        if (isResolved(next.publicKey) && keyBody(next.publicKey) !== keyBody(olds.publicKey)) {
          return { action: "replace" } as const;
        }
        return undefined;
      }),
      reconcile: Effect.fn(function* ({ news, output }) {
        // Observe: the key we recorded, else any key with the same body.
        let key = output
          ? (yield* orUndefinedIfMissing(
              DigitalOcean.getSshKey({ ssh_key_identifier: String(output.id) }),
            ))?.ssh_key
          : undefined;
        let owned = output?.owned ?? false;
        if (!key) {
          const all = yield* DigitalOcean.listSshKeys({ per_page: 200 });
          key = all.ssh_keys.find((k) => keyBody(k.public_key) === keyBody(news.publicKey));
          owned = false;
        }
        // Ensure.
        if (!key) {
          key = (yield* DigitalOcean.createSshKey({ name: news.name, public_key: news.publicKey }))
            .ssh_key;
          owned = true;
        }
        // Sync: only a key we created is renamed.
        if (owned && key.name !== news.name) {
          yield* DigitalOcean.updateSshKey({ ssh_key_identifier: String(key.id), name: news.name });
          key = { ...key, name: news.name };
        }
        return { id: key.id, fingerprint: key.fingerprint, name: key.name, owned };
      }),
      delete: Effect.fn(function* ({ output }) {
        if (!output.owned) return;
        yield* ignoreMissing(DigitalOcean.deleteSshKey({ ssh_key_identifier: String(output.id) }));
      }),
    }),
  );
