import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { changed } from "../digitalocean/common.ts";
import type { Providers } from "./Providers.ts";
import { ssh } from "./Ssh.ts";

export interface NodeLabelsProps {
  /** Public address of a swarm manager, reached over SSH. */
  managerHost: string;
  user?: string;
  nodeId: string;
  /** Labels that placement constraints match, e.g. `{ role: "media" }`. */
  labels: Record<string, string>;
}

export interface NodeLabelsAttributes {
  nodeId: string;
  /** The constraint that selects this node, one per label. */
  constraints: string[];
}

/** Labels a swarm node, so services can be pinned to it with placement constraints. */
export type NodeLabels = Resource<"Host.NodeLabels", NodeLabelsProps, NodeLabelsAttributes, never, Providers>;
export const NodeLabels = Resource<NodeLabels>("Host.NodeLabels");

const LABEL = /^[a-z0-9][a-z0-9._-]*$/i;

/** The `docker node update` arguments that apply `labels`. */
export const labelArgs = (labels: Record<string, string>): string =>
  Object.entries(labels)
    .map(([key, value]) => {
      if (!LABEL.test(key) || !LABEL.test(value)) throw new Error(`invalid node label ${key}=${value}`);
      return `--label-add ${key}=${value}`;
    })
    .join(" ");

export const constraintsFor = (labels: Record<string, string>): string[] =>
  Object.entries(labels).map(([key, value]) => `node.labels.${key}==${value}`);

export const NodeLabelsProvider = () =>
  Provider.succeed(
    NodeLabels,
    NodeLabels.Provider.of({
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, olds }) {
        const next = news as NodeLabelsProps;
        if (changed(next.nodeId, olds.nodeId) || changed(next.managerHost, olds.managerHost)) {
          return { action: "replace" } as const;
        }
        return undefined;
      }),
      reconcile: Effect.fn(function* ({ news }) {
        yield* ssh(
          { user: news.user ?? "root", host: news.managerHost },
          `docker node update ${labelArgs(news.labels)} ${news.nodeId}`,
        );
        return { nodeId: news.nodeId, constraints: constraintsFor(news.labels) };
      }),
      // Labels go away with the node or the swarm; nothing to undo.
      delete: () => Effect.void,
    }),
  );
