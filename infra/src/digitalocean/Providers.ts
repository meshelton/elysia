import * as Provider from "alchemy/Provider";
import type * as DigitalOcean from "@distilled.cloud/digitalocean";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import { ContainerRegistry, ContainerRegistryProvider } from "./ContainerRegistry.ts";
import { CredentialsLive } from "./Credentials.ts";
import { DnsRecord, DnsRecordProvider } from "./DnsRecord.ts";
import { Droplet, DropletProvider, type DropletProviderOptions } from "./Droplet.ts";
import { Firewall, FirewallProvider } from "./Firewall.ts";
import { MachineImage, MachineImageProvider, type MachineImageProviderOptions } from "./MachineImage.ts";
import { MicroVm, MicroVmProvider, type MicroVmProviderOptions } from "./MicroVm.ts";
import { RegistryImage, RegistryImageProvider, type RegistryImageProviderOptions } from "./RegistryImage.ts";
import { SpacesBucket, SpacesBucketProvider } from "./SpacesBucket.ts";
import { SpacesKey, SpacesKeyProvider } from "./SpacesKey.ts";
import { SshKey, SshKeyProvider } from "./SshKey.ts";
import { Vpc, VpcProvider, type VpcProviderOptions } from "./Vpc.ts";

export class Providers extends Provider.ProviderCollection<Providers>()("DigitalOcean") {}

export interface ProvidersOptions
  extends DropletProviderOptions, VpcProviderOptions, MicroVmProviderOptions, RegistryImageProviderOptions, MachineImageProviderOptions {
  /** Where API calls go. Defaults to DigitalOcean, with the token from the environment or doctl. */
  api?: Layer.Layer<DigitalOcean.Credentials | HttpClient.HttpClient>;
}

export const providers = (options: ProvidersOptions = {}) =>
  Layer.effect(Providers, Provider.collection([SshKey, Vpc, Firewall, Droplet, DnsRecord, SpacesKey, SpacesBucket, MicroVm, ContainerRegistry, RegistryImage, MachineImage]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        SshKeyProvider(),
        VpcProvider(options),
        FirewallProvider(),
        DropletProvider(options),
        DnsRecordProvider(),
        SpacesKeyProvider(),
        SpacesBucketProvider(),
        MicroVmProvider(options),
        ContainerRegistryProvider(),
        RegistryImageProvider(options),
        MachineImageProvider(options),
      ),
    ),
    // provideMerge, not provide: handlers run later, in the engine, and read
    // the credentials and HTTP client from the providers layer itself.
    Layer.provideMerge(options.api ?? Layer.mergeAll(CredentialsLive, FetchHttpClient.layer)),
  );
