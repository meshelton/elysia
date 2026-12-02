import * as DigitalOcean from "@distilled.cloud/digitalocean";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { changed, ignoreMissing, orUndefinedIfMissing, poll } from "./common.ts";
import type { Providers } from "./Providers.ts";

export interface MachineImageProps {
  /**
   * The snapshot's name. Include a hash of everything baked in, so a changed
   * recipe is a new name: the stack finds its snapshot again by this name.
   */
  name: string;
  region: string;
  /** Image the build starts from, e.g. `ubuntu-24-04-x64`. */
  baseImage: string;
  /** Size of the short-lived build server. Its disk is the smallest disk the image can be used on. */
  buildSize: string;
  /** DigitalOcean SSH key ids for the build server, so a stuck build can be looked at. */
  sshKeyIds: number[];
  /**
   * cloud-init user data that installs everything and then powers the server
   * off (`power_state: { mode: poweroff }`). Powering off is the only signal
   * that the build is done: nothing connects to the build server.
   */
  userData: string;
  /** Tag only this stack uses; the build server carries it while it exists. */
  ownerTag: string;
}

export interface MachineImageAttributes {
  /** The snapshot's id, usable as a Droplet's `image`. */
  id: number;
  name: string;
}

/**
 * A Droplet snapshot with software already installed, so a server created
 * from it starts in the time it takes to boot.
 *
 * Building it: create a server from the base image, let its cloud-init run
 * and power it off, snapshot it, delete the server. That happens once per
 * recipe; afterwards the snapshot is simply found again. Snapshots cost
 * $0.06 per GB a month.
 */
export type MachineImage = Resource<
  "DigitalOcean.MachineImage",
  MachineImageProps,
  MachineImageAttributes,
  never,
  Providers
>;
export const MachineImage = Resource<MachineImage>("DigitalOcean.MachineImage");

/** The build did not finish in time, or the snapshot failed. */
export class MachineImageBuildFailed extends Error {
  readonly _tag = "MachineImageBuildFailed";
}

class NotYet extends Error {
  readonly _tag = "NotYet";
}

/** Polling: how often, and how many times, for the build and for the snapshot. Tests shorten them. */
export interface MachineImageProviderOptions {
  buildPollMs?: number;
  buildPolls?: number;
}

export const builderName = (imageName: string): string => `${imageName}-build`;

export const MachineImageProvider = (options: MachineImageProviderOptions = {}) => {
  // Installing Docker and pulling a few gigabytes of images takes two to
  // four minutes; a snapshot of the result a few more. 15 minutes each.
  const polling = poll(options.buildPollMs ?? 10_000, options.buildPolls ?? 90);
  const waiting = <A, E, R>(effect: Effect.Effect<A, E | NotYet, R>, what: string) =>
    effect.pipe(
      Effect.retry({ ...polling, while: (error) => error instanceof NotYet }),
      Effect.catchIf(
        (error): error is NotYet => error instanceof NotYet,
        () => Effect.fail(new MachineImageBuildFailed(`${what} did not finish in time`)),
      ),
    );

  /** The account's Droplet snapshot with this name, if there is one. */
  const findByName = (name: string) =>
    DigitalOcean.listSnapshots({ resource_type: "droplet", per_page: 200 }).pipe(
      Effect.map((r) => r.snapshots.find((s) => s.name === name)),
      Effect.map((s) => (s ? { id: Number(s.id), name: s.name } : undefined)),
    );

  const findBuilder = (props: MachineImageProps) =>
    DigitalOcean.listDroplets({ tag_name: props.ownerTag, per_page: 200 }).pipe(
      Effect.map((r) => r.droplets.find((d) => d.name === builderName(props.name))),
    );

  const build = Effect.fn(function* (props: MachineImageProps) {
    // A build server left by an interrupted deploy is picked up, not doubled.
    let builder = yield* findBuilder(props);
    if (!builder) {
      const created = yield* DigitalOcean.createDroplet({
        body: {
          name: builderName(props.name),
          region: props.region,
          size: props.buildSize,
          image: props.baseImage,
          ssh_keys: props.sshKeyIds,
          tags: [props.ownerTag],
          user_data: props.userData,
        },
      });
      builder = created.droplet;
      if (!builder) return yield* Effect.die(new Error("DigitalOcean returned no Droplet"));
    }
    const builderId = builder.id;

    // cloud-init powers the server off when it has finished.
    yield* waiting(
      DigitalOcean.getDroplet({ droplet_id: builderId }).pipe(
        Effect.flatMap((r) =>
          r.droplet?.status === "off" ? Effect.void : Effect.fail(new NotYet(`build server is ${r.droplet?.status}`)),
        ),
      ),
      "the image build",
    );

    const started = yield* DigitalOcean.postDropletAction({
      droplet_id: builderId,
      body: { type: "snapshot", name: props.name },
    });
    yield* waiting(
      DigitalOcean.getDropletAction({ droplet_id: builderId, action_id: started.action.id }).pipe(
        Effect.flatMap((r): Effect.Effect<void, MachineImageBuildFailed | NotYet> => {
          if (r.action.status === "completed") return Effect.void;
          if (r.action.status === "errored") return Effect.fail(new MachineImageBuildFailed("the snapshot failed"));
          return Effect.fail(new NotYet("snapshot in progress"));
        }),
      ),
      "the snapshot",
    );
    const snapshot = yield* findByName(props.name);
    if (!snapshot) return yield* Effect.fail(new MachineImageBuildFailed("the snapshot was made but cannot be found"));

    yield* ignoreMissing(DigitalOcean.dropletsDestroy({ droplet_id: builderId }));
    // DigitalOcean made the tag with the build server and would keep it forever.
    yield* ignoreMissing(DigitalOcean.deleteTag({ tag_id: props.ownerTag }));
    return snapshot;
  });

  return Provider.succeed(
    MachineImage,
    MachineImage.Provider.of({
      stables: ["id"],
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, olds }) {
        const next = news as MachineImageProps;
        // A snapshot cannot be changed. The new one is built before the old
        // one is deleted, so servers can move over to it in the same deploy.
        if ((["name", "region", "baseImage", "userData"] as const).some((field) => changed(next[field], olds[field]))) {
          return { action: "replace" } as const;
        }
        return undefined;
      }),
      reconcile: Effect.fn(function* ({ news, output }) {
        if (output) {
          const live = yield* orUndefinedIfMissing(DigitalOcean.getSnapshot({ snapshot_id: String(output.id) }));
          if (live) return output;
        }
        const existing = yield* findByName(news.name);
        if (existing) return existing;
        return yield* build(news);
      }),
      delete: Effect.fn(function* ({ output, olds }) {
        yield* ignoreMissing(DigitalOcean.deleteSnapshot({ snapshot_id: String(output.id) }));
        // A build server from an interrupted build would otherwise keep costing money.
        const builder = yield* findBuilder(olds);
        if (builder) yield* ignoreMissing(DigitalOcean.dropletsDestroy({ droplet_id: builder.id }));
      }),
    }),
  );
};
