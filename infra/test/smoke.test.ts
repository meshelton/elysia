// Catches a version mismatch between alchemy, its providers, effect and the
// DigitalOcean SDK: everything the stack is written against must import.
import { expect, it } from "vitest";
import * as Alchemy from "alchemy";
import * as Docker from "@alchemy.run/docker";
import * as Cluster from "@alchemy.run/effect-cluster";
import * as ClusterDocker from "@alchemy.run/effect-cluster/Docker";
import * as DigitalOcean from "@distilled.cloud/digitalocean";

it("alchemy, its Docker and cluster providers, and the DigitalOcean SDK load", () => {
  expect(typeof Alchemy.Stack).toBe("function");
  for (const resource of ["Context", "Swarm", "Container", "Service", "Network", "Volume"] as const) {
    expect(Docker[resource], `Docker.${resource}`).toBeDefined();
  }
  expect(typeof Docker.providers).toBe("function");
  expect(typeof Cluster.providers).toBe("function");
  expect(typeof ClusterDocker.SwarmPool).toBe("function");
  expect(typeof ClusterDocker.Database).toBe("function");
  expect(Object.keys(DigitalOcean).length).toBeGreaterThan(0);
});
