// Catches a version mismatch between effect and the @effect/* packages:
// every module the backend is built on must import and expose its entry points.
import { expect, it } from "vitest";
import * as Entity from "effect/cluster/Entity";
import * as Sharding from "effect/cluster/Sharding";
import * as ClusterWorkflowEngine from "effect/cluster/ClusterWorkflowEngine";
import * as Workflow from "effect/workflow/Workflow";
import * as Activity from "effect/workflow/Activity";
import * as EventLog from "effect/eventlog/EventLog";
import * as HttpApi from "effect/http-api/HttpApi";
import * as PgClient from "@effect/sql-pg/PgClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";

it("effect cluster, workflow, eventlog, http-api and sql-pg modules load", () => {
  expect(typeof Entity.make).toBe("function");
  expect(Sharding.Sharding).toBeDefined();
  expect(ClusterWorkflowEngine.layer).toBeDefined();
  expect(typeof Workflow.make).toBe("function");
  expect(typeof Activity.make).toBe("function");
  expect(EventLog.EventLog).toBeDefined();
  expect(typeof HttpApi.make).toBe("function");
  expect(PgClient.layer).toBeDefined();
  expect(NodeHttpServer.layer).toBeDefined();
});
