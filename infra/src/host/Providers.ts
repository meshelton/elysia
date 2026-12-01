import * as Provider from "alchemy/Provider";
import * as Layer from "effect/Layer";
import { HostReady, HostReadyProvider } from "./HostReady.ts";
import { NodeLabels, NodeLabelsProvider } from "./NodeLabels.ts";
import { SwarmWorker, SwarmWorkerProvider } from "./SwarmWorker.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("Host") {}

export const providers = () =>
  Layer.effect(Providers, Provider.collection([HostReady, SwarmWorker, NodeLabels])).pipe(
    Layer.provide(Layer.mergeAll(HostReadyProvider(), SwarmWorkerProvider(), NodeLabelsProvider())),
  );
