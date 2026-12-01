/**
 * The recordings bucket: a new Spaces bucket the stack creates, and a key
 * that can only read and write that bucket, for Egress.
 */
import * as Output from "alchemy/Output";
import { Random } from "alchemy/Random";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as DO from "./digitalocean/index.ts";
import { Hosts, HostsLive } from "./Hosts.ts";

export interface RecordingsShape {
  readonly bucket: Output.Output<string>;
  readonly endpoint: Output.Output<string>;
  readonly region: string;
  readonly accessKey: Output.Output<string>;
  readonly secretKey: Output.Output<Redacted.Redacted<string>>;
}

export class Recordings extends Context.Service<Recordings, RecordingsShape>()("SmashClips.Recordings") {}

export const RecordingsLive = Layer.effect(
  Recordings,
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return undefined as never;
    const hosts = yield* Hosts;
    const region = hosts.settings.region;

    // Bucket names are shared by everyone in the region, hence the random suffix.
    const suffix = yield* Random("RecordingsSuffix", { bytes: 3 });
    // Creating a bucket needs a key with access to all buckets. It is used
    // for nothing else and never leaves the stack's state.
    const admin = yield* DO.SpacesKey("SpacesAdminKey", {
      name: `${hosts.prefix}-admin`,
      grants: [{ bucket: "", permission: "fullaccess" }],
    });
    const bucket = yield* DO.SpacesBucket("RecordingsBucket", {
      name: suffix.text.pipe(
        Output.map((text) => `${hosts.prefix}-recordings-${Redacted.value(text)}`),
      ) as unknown as string,
      region,
      accessKey: admin.accessKey,
      secretKey: admin.secretKey,
      // Phase 1 only: `alchemy destroy` must leave nothing behind. Turn this
      // off before real nights are recorded.
      emptyOnDestroy: true,
    });
    const key = yield* DO.SpacesKey("RecordingsKey", {
      name: `${hosts.prefix}-recordings`,
      grants: [{ bucket: bucket.name, permission: "readwrite" }],
    });
    return {
      bucket: bucket.name,
      endpoint: bucket.endpoint,
      region,
      accessKey: key.accessKey,
      secretKey: key.secretKey,
    };
  }),
).pipe(Layer.provide(HostsLive));
