import { expect, it } from "vitest";
import { whereabouts } from "../src/cluster/Probe.ts";

it("reports the pool and node a runner was given", () => {
  expect(whereabouts({ CLUSTER_POOL: "sc2-spike-vision", SWARM_NODE: "sc2-spike-media" }, "abc123")).toEqual({
    pool: "sc2-spike-vision",
    host: "abc123",
    node: "sc2-spike-media",
  });
});

it("says unknown outside a runner", () => {
  expect(whereabouts({}, "laptop")).toEqual({ pool: "unknown", host: "laptop", node: "unknown" });
});
